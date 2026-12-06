package tunnel

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
)

const (
	headscaleMaxResponseBytes = 4 << 20 // 4 MiB
	headscaleMaxErrorBytes    = 4096
)

// CreatePreAuthKeyInput defines the parameters for issuing a Headscale pre-auth key.
type CreatePreAuthKeyInput struct {
	Reusable   bool
	Ephemeral  bool
	Expiration time.Time
	ACLTags    []string
}

// PreAuthKey represents a newly issued Headscale pre-auth key.
type PreAuthKey struct {
	ID         string
	Key        string
	Expiration time.Time
}

// ControlPlaneClient abstracts Headscale REST v1 admin operations so handlers
// can be tested deterministically with mocks.
type ControlPlaneClient interface {
	CreatePreAuthKey(ctx context.Context, input CreatePreAuthKeyInput) (PreAuthKey, error)
	DeleteNodesByName(ctx context.Context, hostname string) (deletedIDs []string, err error)
	DeleteNodeByID(ctx context.Context, nodeID string) error
}

// DeterministicNodeName returns a stable, RFC-1123 compliant 20-character node
// name of the form "bc-<sha256(userID)[:8]>-<sha256(deviceKey)[:8]>".
func DeterministicNodeName(userID, deviceKey string) string {
	userSum := sha256.Sum256([]byte(strings.TrimSpace(userID)))
	deviceSum := sha256.Sum256([]byte(strings.TrimSpace(deviceKey)))
	return fmt.Sprintf(
		"bc-%s-%s",
		hex.EncodeToString(userSum[:])[:8],
		hex.EncodeToString(deviceSum[:])[:8],
	)
}

// HeadscaleClient implements ControlPlaneClient against Headscale v0.29.8 REST v1.
type HeadscaleClient struct {
	baseURL    string
	apiKey     string
	user       string
	httpClient *http.Client

	mu             sync.Mutex
	resolvedUserID string
}

// NewHeadscaleClient constructs a Headscale REST v1 admin client.
func NewHeadscaleClient(baseURL, apiKey, user string, httpClient *http.Client) *HeadscaleClient {
	if httpClient == nil {
		httpClient = &http.Client{Timeout: DefaultHeadscaleTimeout}
	}
	return &HeadscaleClient{
		baseURL:    strings.TrimRight(strings.TrimSpace(baseURL), "/"),
		apiKey:     strings.TrimSpace(apiKey),
		user:       strings.TrimSpace(user),
		httpClient: httpClient,
	}
}

// flexString decodes either a JSON string or a JSON number into a string.
// Headscale protojson encodes uint64 IDs as strings, while older proxies may
// pass raw JSON numbers.
type flexString string

func (f *flexString) UnmarshalJSON(data []byte) error {
	trimmed := bytes.TrimSpace(data)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		*f = ""
		return nil
	}
	if trimmed[0] == '"' {
		var s string
		if err := json.Unmarshal(trimmed, &s); err != nil {
			return err
		}
		*f = flexString(s)
		return nil
	}
	var num json.Number
	if err := json.Unmarshal(trimmed, &num); err != nil {
		return err
	}
	*f = flexString(num.String())
	return nil
}

type headscaleUser struct {
	ID   flexString `json:"id"`
	Name string     `json:"name"`
}

type headscaleUsersResponse struct {
	Users []headscaleUser `json:"users"`
}

type createPreAuthKeyRequest struct {
	User       string   `json:"user"`
	Reusable   bool     `json:"reusable"`
	Ephemeral  bool     `json:"ephemeral"`
	Expiration string   `json:"expiration"`
	ACLTags    []string `json:"aclTags,omitempty"`
}

type createPreAuthKeyResponse struct {
	PreAuthKey struct {
		ID         flexString `json:"id"`
		Key        string     `json:"key"`
		Expiration string     `json:"expiration"`
	} `json:"preAuthKey"`
}

type headscaleNode struct {
	ID        flexString `json:"id"`
	Name      string     `json:"name"`
	GivenName string     `json:"givenName"`
}

type headscaleNodesResponse struct {
	Nodes []headscaleNode `json:"nodes"`
}

// CreatePreAuthKey issues a Headscale pre-auth key for the configured user.
func (c *HeadscaleClient) CreatePreAuthKey(ctx context.Context, input CreatePreAuthKeyInput) (PreAuthKey, error) {
	if c.baseURL == "" || c.apiKey == "" {
		return PreAuthKey{}, errors.New("headscale client is not configured")
	}

	userID, err := c.resolveUserID(ctx)
	if err != nil {
		return PreAuthKey{}, err
	}

	exp := input.Expiration.UTC()
	if exp.IsZero() {
		exp = time.Now().UTC().Add(time.Duration(DefaultPreAuthTTLSeconds) * time.Second)
	}

	reqBody := createPreAuthKeyRequest{
		User:       userID,
		Reusable:   input.Reusable,
		Ephemeral:  input.Ephemeral,
		Expiration: exp.Format(time.RFC3339),
		ACLTags:    input.ACLTags,
	}
	rawReq, err := json.Marshal(reqBody)
	if err != nil {
		return PreAuthKey{}, fmt.Errorf("marshal headscale preauthkey request: %w", err)
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.baseURL+"/api/v1/preauthkey", bytes.NewReader(rawReq))
	if err != nil {
		return PreAuthKey{}, fmt.Errorf("build headscale preauthkey request: %w", err)
	}
	c.setHeaders(req, true)

	resp, err := c.httpClient.Do(req)
	if err != nil {
		return PreAuthKey{}, fmt.Errorf("headscale create preauthkey: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return PreAuthKey{}, readHeadscaleError("create preauthkey", resp)
	}

	var parsed createPreAuthKeyResponse
	if err := json.NewDecoder(io.LimitReader(resp.Body, headscaleMaxResponseBytes)).Decode(&parsed); err != nil {
		return PreAuthKey{}, fmt.Errorf("decode headscale preauthkey response: %w", err)
	}
	key := strings.TrimSpace(parsed.PreAuthKey.Key)
	if key == "" {
		return PreAuthKey{}, errors.New("headscale preauthkey response missing key")
	}

	parsedExp := exp
	if rawExp := strings.TrimSpace(parsed.PreAuthKey.Expiration); rawExp != "" {
		if t, err := time.Parse(time.RFC3339Nano, rawExp); err == nil {
			parsedExp = t.UTC()
		} else if t, err := time.Parse(time.RFC3339, rawExp); err == nil {
			parsedExp = t.UTC()
		}
	}

	return PreAuthKey{
		ID:         strings.TrimSpace(string(parsed.PreAuthKey.ID)),
		Key:        key,
		Expiration: parsedExp,
	}, nil
}

// DeleteNodesByName lists all nodes in Headscale and deletes every node whose
// name or givenName matches hostname.
func (c *HeadscaleClient) DeleteNodesByName(ctx context.Context, hostname string) ([]string, error) {
	hostname = strings.TrimSpace(hostname)
	if hostname == "" {
		return nil, nil
	}
	if c.baseURL == "" || c.apiKey == "" {
		return nil, errors.New("headscale client is not configured")
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.baseURL+"/api/v1/node", nil)
	if err != nil {
		return nil, fmt.Errorf("build headscale list nodes request: %w", err)
	}
	c.setHeaders(req, false)

	resp, err := c.httpClient.Do(req)
	if err != nil {
		return nil, fmt.Errorf("headscale list nodes: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, readHeadscaleError("list nodes", resp)
	}

	var parsed headscaleNodesResponse
	if err := json.NewDecoder(io.LimitReader(resp.Body, headscaleMaxResponseBytes)).Decode(&parsed); err != nil {
		return nil, fmt.Errorf("decode headscale list nodes response: %w", err)
	}

	var deletedIDs []string
	for _, node := range parsed.Nodes {
		if strings.TrimSpace(node.Name) != hostname && strings.TrimSpace(node.GivenName) != hostname {
			continue
		}
		id := strings.TrimSpace(string(node.ID))
		if id == "" {
			continue
		}
		if err := c.DeleteNodeByID(ctx, id); err != nil {
			return deletedIDs, err
		}
		deletedIDs = append(deletedIDs, id)
	}

	return deletedIDs, nil
}

// DeleteNodeByID removes a node by its Headscale node ID. HTTP 404 is treated
// as an idempotent success.
func (c *HeadscaleClient) DeleteNodeByID(ctx context.Context, nodeID string) error {
	nodeID = strings.TrimSpace(nodeID)
	if nodeID == "" {
		return errors.New("headscale node id is required")
	}
	if c.baseURL == "" || c.apiKey == "" {
		return errors.New("headscale client is not configured")
	}

	endpoint := c.baseURL + "/api/v1/node/" + url.PathEscape(nodeID)
	req, err := http.NewRequestWithContext(ctx, http.MethodDelete, endpoint, nil)
	if err != nil {
		return fmt.Errorf("build headscale delete node request: %w", err)
	}
	c.setHeaders(req, false)

	resp, err := c.httpClient.Do(req)
	if err != nil {
		return fmt.Errorf("headscale delete node %s: %w", nodeID, err)
	}
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusNotFound || (resp.StatusCode >= 200 && resp.StatusCode < 300) {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, headscaleMaxErrorBytes))
		return nil
	}
	return readHeadscaleError("delete node "+nodeID, resp)
}

func (c *HeadscaleClient) resolveUserID(ctx context.Context) (string, error) {
	c.mu.Lock()
	cached := c.resolvedUserID
	c.mu.Unlock()
	if cached != "" {
		return cached, nil
	}

	if c.user == "" {
		return "", errors.New("headscale user is not configured")
	}
	if isNumericID(c.user) {
		c.mu.Lock()
		c.resolvedUserID = c.user
		c.mu.Unlock()
		return c.user, nil
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.baseURL+"/api/v1/user", nil)
	if err != nil {
		return "", fmt.Errorf("build headscale list users request: %w", err)
	}
	c.setHeaders(req, false)

	resp, err := c.httpClient.Do(req)
	if err != nil {
		return "", fmt.Errorf("headscale list users: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return "", readHeadscaleError("list users", resp)
	}

	var parsed headscaleUsersResponse
	if err := json.NewDecoder(io.LimitReader(resp.Body, headscaleMaxResponseBytes)).Decode(&parsed); err != nil {
		return "", fmt.Errorf("decode headscale list users response: %w", err)
	}

	for _, u := range parsed.Users {
		if strings.TrimSpace(u.Name) == c.user {
			id := strings.TrimSpace(string(u.ID))
			if id == "" {
				return "", fmt.Errorf("headscale user %q has empty id", c.user)
			}
			c.mu.Lock()
			c.resolvedUserID = id
			c.mu.Unlock()
			return id, nil
		}
	}

	return "", fmt.Errorf("headscale user %q not found", c.user)
}

func (c *HeadscaleClient) setHeaders(req *http.Request, withJSONBody bool) {
	req.Header.Set("Authorization", "Bearer "+c.apiKey)
	req.Header.Set("Accept", "application/json")
	if withJSONBody {
		req.Header.Set("Content-Type", "application/json")
	}
}

func isNumericID(s string) bool {
	if s == "" {
		return false
	}
	for i := 0; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return false
		}
	}
	return true
}

func readHeadscaleError(op string, resp *http.Response) error {
	body, _ := io.ReadAll(io.LimitReader(resp.Body, headscaleMaxErrorBytes))
	msg := strings.TrimSpace(string(body))
	if msg == "" {
		return fmt.Errorf("headscale %s returned status %d", op, resp.StatusCode)
	}
	return fmt.Errorf("headscale %s returned status %d: %s", op, resp.StatusCode, msg)
}
