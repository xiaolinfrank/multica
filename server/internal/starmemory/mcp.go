package starmemory

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"slices"
	"strings"
)

const (
	mcpServerName          = "star-memory"
	defaultMCPVersion      = "dev"
	defaultProtocolVersion = "2024-11-05"
	defaultSearchLimit     = 5

	jsonRPCParseError     = -32700
	jsonRPCInvalidRequest = -32600
	jsonRPCMethodNotFound = -32601
	jsonRPCInvalidParams  = -32602
)

// MCPServer serves Star Memory tools over newline-delimited JSON-RPC 2.0 stdio.
type MCPServer struct {
	Store   *Store
	Version string
}

type jsonRPCRequest struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id,omitempty"`
	Method  string          `json:"method"`
	Params  json.RawMessage `json:"params,omitempty"`
}

type jsonRPCResponse struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id"`
	Result  any             `json:"result,omitempty"`
	Error   *jsonRPCError   `json:"error,omitempty"`
}

type jsonRPCError struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
}

type initializeParams struct {
	ProtocolVersion string `json:"protocolVersion"`
}

type initializeResult struct {
	ProtocolVersion string                 `json:"protocolVersion"`
	Capabilities    initializeCapabilities `json:"capabilities"`
	ServerInfo      serverInfo             `json:"serverInfo"`
}

type initializeCapabilities struct {
	Tools map[string]any `json:"tools"`
}

type serverInfo struct {
	Name    string `json:"name"`
	Version string `json:"version"`
}

type mcpTool struct {
	Name        string         `json:"name"`
	Description string         `json:"description"`
	InputSchema map[string]any `json:"inputSchema"`
}

type listToolsResult struct {
	Tools []mcpTool `json:"tools"`
}

type callToolParams struct {
	Name      string          `json:"name"`
	Arguments json.RawMessage `json:"arguments"`
}

type toolContentBlock struct {
	Type string `json:"type"`
	Text string `json:"text"`
}

type callToolResult struct {
	Content []toolContentBlock `json:"content"`
	IsError bool               `json:"isError"`
}

// Run processes newline-delimited JSON-RPC 2.0 MCP requests from in and writes
// responses to out until EOF or an I/O error occurs.
func (s *MCPServer) Run(in io.Reader, out io.Writer) error {
	if s == nil || s.Store == nil {
		return errors.New("starmemory: store is required")
	}
	if in == nil || out == nil {
		return errors.New("starmemory: input and output streams are required")
	}

	profiles, err := s.Store.profileIDs()
	if err != nil {
		return err
	}
	needsInit := !slices.Contains(profiles, DefaultProfileID)
	if !needsInit {
		if _, err := s.Store.OpenProfile(DefaultProfileID); errors.Is(err, fs.ErrNotExist) {
			needsInit = true
		}
	}
	if needsInit {
		if err := s.Store.Init(); err != nil {
			return err
		}
	}

	reader := bufio.NewReaderSize(in, 64*1024)
	for {
		line, readErr := reader.ReadBytes('\n')
		if readErr != nil && !errors.Is(readErr, io.EOF) {
			return readErr
		}

		trimmed := bytes.TrimSpace(line)
		if len(trimmed) > 0 {
			if resp := s.handleMessage(trimmed); resp != nil {
				if err := writeJSONRPCResponse(out, resp); err != nil {
					return err
				}
			}
		}

		if errors.Is(readErr, io.EOF) {
			return nil
		}
	}
}

func writeJSONRPCResponse(out io.Writer, resp *jsonRPCResponse) error {
	payload, err := json.Marshal(resp)
	if err != nil {
		return err
	}
	payload = append(payload, '\n')
	_, err = out.Write(payload)
	return err
}

func (s *MCPServer) handleMessage(raw []byte) *jsonRPCResponse {
	var req jsonRPCRequest
	if err := json.Unmarshal(raw, &req); err != nil {
		var syntaxErr *json.SyntaxError
		if errors.As(err, &syntaxErr) {
			return errorResponse(nil, jsonRPCParseError, "Parse error")
		}
		return errorResponse(nil, jsonRPCInvalidRequest, "Invalid Request")
	}

	if req.JSONRPC != "2.0" || req.Method == "" || !validRequestID(req.ID) {
		return errorResponse(nil, jsonRPCInvalidRequest, "Invalid Request")
	}
	if req.Method == "notifications/initialized" || len(req.ID) == 0 {
		return nil
	}
	id := req.ID

	switch req.Method {
	case "initialize":
		return s.handleInitialize(id, req.Params)
	case "ping":
		return resultResponse(id, map[string]any{})
	case "tools/list":
		return resultResponse(id, listToolsResult{Tools: mcpToolDefinitions()})
	case "tools/call":
		return s.handleToolsCall(id, req.Params)
	default:
		return errorResponse(id, jsonRPCMethodNotFound, "Method not found")
	}
}

func validRequestID(id json.RawMessage) bool {
	if len(id) == 0 || bytes.Equal(id, []byte("null")) {
		return true
	}
	return id[0] == '"' || id[0] == '-' || (id[0] >= '0' && id[0] <= '9')
}

func (s *MCPServer) handleInitialize(id json.RawMessage, rawParams json.RawMessage) *jsonRPCResponse {
	var params initializeParams
	if len(bytes.TrimSpace(rawParams)) > 0 && !bytes.Equal(bytes.TrimSpace(rawParams), []byte("null")) {
		if err := json.Unmarshal(rawParams, &params); err != nil {
			return errorResponse(id, jsonRPCInvalidParams, "Invalid params")
		}
	}

	protocol := negotiateProtocolVersion(params.ProtocolVersion)
	version := strings.TrimSpace(s.Version)
	if version == "" {
		version = defaultMCPVersion
	}

	return resultResponse(id, initializeResult{
		ProtocolVersion: protocol,
		Capabilities: initializeCapabilities{
			Tools: map[string]any{},
		},
		ServerInfo: serverInfo{
			Name:    mcpServerName,
			Version: version,
		},
	})
}

func negotiateProtocolVersion(requested string) string {
	switch requested {
	case "2024-11-05", "2025-03-26", "2025-06-18":
		return requested
	default:
		return defaultProtocolVersion
	}
}

func (s *MCPServer) handleToolsCall(id json.RawMessage, rawParams json.RawMessage) *jsonRPCResponse {
	var params callToolParams
	if err := json.Unmarshal(rawParams, &params); err != nil || strings.TrimSpace(params.Name) == "" {
		return errorResponse(id, jsonRPCInvalidParams, "Invalid params")
	}

	data, err := s.callTool(params.Name, params.Arguments)
	if err != nil {
		return resultResponse(id, toolErrorResult(err))
	}

	encoded, err := json.Marshal(data)
	if err != nil {
		return resultResponse(id, toolErrorResult(err))
	}
	return resultResponse(id, callToolResult{
		Content: []toolContentBlock{
			{Type: "text", Text: string(encoded)},
		},
		IsError: false,
	})
}

func toolErrorResult(err error) callToolResult {
	encoded, marshalErr := json.Marshal(map[string]string{"error": err.Error()})
	text := err.Error()
	if marshalErr == nil {
		text = string(encoded)
	}
	return callToolResult{
		Content: []toolContentBlock{
			{Type: "text", Text: text},
		},
		IsError: true,
	}
}

func (s *MCPServer) callTool(name string, rawArgs json.RawMessage) (any, error) {
	args := normalizeJSONObjectArgs(rawArgs)
	if args[0] != '{' {
		return nil, errors.New("arguments must be an object")
	}

	switch name {
	case "memory_list_profiles":
		profiles, err := s.Store.ListProfiles()
		if err != nil {
			return nil, err
		}
		return map[string]any{"profiles": profiles}, nil

	case "memory_create_profile":
		var input struct {
			ProfileID string `json:"profile_id"`
			Name      string `json:"name"`
			Persona   string `json:"persona"`
		}
		if err := json.Unmarshal(args, &input); err != nil {
			return nil, fmt.Errorf("invalid arguments: %w", err)
		}
		if strings.TrimSpace(input.ProfileID) == "" {
			return nil, errors.New("profile_id is required")
		}
		return s.Store.CreateProfile(input.ProfileID, input.Name, input.Persona)

	case "memory_delete_profile":
		var input struct {
			ProfileID string `json:"profile_id"`
		}
		if err := json.Unmarshal(args, &input); err != nil {
			return nil, fmt.Errorf("invalid arguments: %w", err)
		}
		profileID := input.ProfileID
		if profileID == "" {
			return nil, errors.New("profile_id is required")
		}
		if err := s.Store.DeleteProfile(profileID); err != nil {
			return nil, err
		}
		return map[string]any{
			"profile_id": profileID,
			"deleted":    true,
		}, nil

	case "memory_open_profile":
		var input struct {
			ProfileID string `json:"profile_id"`
		}
		if err := json.Unmarshal(args, &input); err != nil {
			return nil, fmt.Errorf("invalid arguments: %w", err)
		}
		return s.Store.OpenProfile(resolveProfileID(input.ProfileID))

	case "memory_search":
		var input struct {
			ProfileID string `json:"profile_id"`
			Query     string `json:"query"`
			Limit     *int   `json:"limit"`
		}
		if err := json.Unmarshal(args, &input); err != nil {
			return nil, fmt.Errorf("invalid arguments: %w", err)
		}
		profileID := resolveProfileID(input.ProfileID)
		limit := defaultSearchLimit
		if input.Limit != nil {
			limit = max(1, *input.Limit)
		}
		results, err := s.Store.Search(profileID, input.Query, limit)
		if err != nil {
			return nil, err
		}
		return map[string]any{
			"profile_id": profileID,
			"query":      input.Query,
			"results":    results,
		}, nil

	case "memory_read":
		var input struct {
			ProfileID string `json:"profile_id"`
			ConceptID string `json:"concept_id"`
		}
		if err := json.Unmarshal(args, &input); err != nil {
			return nil, fmt.Errorf("invalid arguments: %w", err)
		}
		if strings.TrimSpace(input.ConceptID) == "" {
			return nil, errors.New("concept_id is required")
		}
		return s.Store.ReadConcept(resolveProfileID(input.ProfileID), input.ConceptID)

	case "memory_write":
		var input struct {
			ProfileID string `json:"profile_id"`
			WriteConceptInput
		}
		if err := json.Unmarshal(args, &input); err != nil {
			return nil, fmt.Errorf("invalid arguments: %w", err)
		}
		if strings.TrimSpace(input.ConceptID) == "" {
			return nil, errors.New("concept_id is required")
		}
		if strings.TrimSpace(input.Type) == "" {
			return nil, errors.New("type is required")
		}
		return s.Store.WriteConcept(resolveProfileID(input.ProfileID), input.WriteConceptInput)

	case "memory_append_log":
		var input struct {
			ProfileID string `json:"profile_id"`
			Action    string `json:"action"`
			Detail    string `json:"detail"`
		}
		if err := json.Unmarshal(args, &input); err != nil {
			return nil, fmt.Errorf("invalid arguments: %w", err)
		}
		if strings.TrimSpace(input.Action) == "" || strings.TrimSpace(input.Detail) == "" {
			return nil, errors.New("action and detail are required")
		}
		profileID := resolveProfileID(input.ProfileID)
		if err := s.Store.AppendLog(profileID, input.Action, input.Detail); err != nil {
			return nil, err
		}
		return map[string]any{
			"profile_id": profileID,
			"action":     input.Action,
			"detail":     input.Detail,
			"ok":         true,
		}, nil

	default:
		return nil, fmt.Errorf("unknown tool: %s", name)
	}
}

func normalizeJSONObjectArgs(raw json.RawMessage) json.RawMessage {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return json.RawMessage("{}")
	}
	return trimmed
}

func resolveProfileID(id string) string {
	if id == "" {
		return DefaultProfileID
	}
	return id
}

func resultResponse(id json.RawMessage, result any) *jsonRPCResponse {
	return &jsonRPCResponse{
		JSONRPC: "2.0",
		ID:      id,
		Result:  result,
	}
}

func errorResponse(id json.RawMessage, code int, message string) *jsonRPCResponse {
	if len(id) == 0 {
		id = json.RawMessage("null")
	}
	return &jsonRPCResponse{
		JSONRPC: "2.0",
		ID:      id,
		Error: &jsonRPCError{
			Code:    code,
			Message: message,
		},
	}
}

func mcpToolDefinitions() []mcpTool {
	profileIDProperty := map[string]any{
		"type":        "string",
		"description": fmt.Sprintf("Memory profile ID (defaults to %q).", DefaultProfileID),
		"default":     DefaultProfileID,
	}

	return []mcpTool{
		{
			Name:        "memory_list_profiles",
			Description: "List all available Star Memory profiles.",
			InputSchema: map[string]any{
				"type":       "object",
				"properties": map[string]any{},
			},
		},
		{
			Name:        "memory_create_profile",
			Description: "Create a new Star Memory profile bundle with optional display name and persona.",
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"profile_id": map[string]any{
						"type":        "string",
						"description": "Unique profile identifier matching ^[a-z0-9][a-z0-9_-]{0,63}$.",
					},
					"name": map[string]any{
						"type":        "string",
						"description": "Human-readable display name for the profile.",
					},
					"persona": map[string]any{
						"type":        "string",
						"description": "Persona and operating instructions stored in PROFILE.md.",
					},
				},
				"required": []string{"profile_id"},
			},
		},
		{
			Name:        "memory_delete_profile",
			Description: "Permanently delete a Star Memory profile and all of its concepts.",
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"profile_id": map[string]any{
						"type":        "string",
						"description": "Profile identifier to delete.",
					},
				},
				"required": []string{"profile_id"},
			},
		},
		{
			Name:        "memory_open_profile",
			Description: "Open a Star Memory profile and return its persona, concept index, and activity log.",
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"profile_id": profileIDProperty,
				},
			},
		},
		{
			Name:        "memory_search",
			Description: "Search concepts within a Star Memory profile using BM25 ranking.",
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"profile_id": profileIDProperty,
					"query": map[string]any{
						"type":        "string",
						"description": "Search query string.",
					},
					"limit": map[string]any{
						"type":        "integer",
						"description": "Maximum number of results to return (default 5, range 1..50).",
						"default":     defaultSearchLimit,
						"minimum":     1,
						"maximum":     50,
					},
				},
				"required": []string{"query"},
			},
		},
		{
			Name:        "memory_read",
			Description: "Read a single concept Markdown document and its metadata from a Star Memory profile.",
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"profile_id": profileIDProperty,
					"concept_id": map[string]any{
						"type":        "string",
						"description": "Canonical concept path without .md extension (e.g. projects/demo-app or playbook).",
					},
				},
				"required": []string{"concept_id"},
			},
		},
		{
			Name:        "memory_write",
			Description: "Create or update a concept entry in a Star Memory profile and refresh its index.",
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"profile_id": profileIDProperty,
					"concept_id": map[string]any{
						"type":        "string",
						"description": "Canonical concept path (e.g. projects/demo-app, expertise/go-testing, playbook).",
					},
					"type": map[string]any{
						"type":        "string",
						"description": "Required concept category such as Project, Reference, Decision, SOP, or Pitfall.",
					},
					"title": map[string]any{
						"type":        "string",
						"description": "Optional human-readable title (defaults to concept basename).",
					},
					"description": map[string]any{
						"type":        "string",
						"description": "Optional one-line summary for index and search snippets.",
					},
					"body": map[string]any{
						"type":        "string",
						"description": "Markdown body containing distilled knowledge.",
					},
					"tags": map[string]any{
						"type":        "array",
						"description": "Optional list of search tags.",
						"items": map[string]any{
							"type": "string",
						},
					},
					"extra_json": map[string]any{
						"type":        "string",
						"description": "Optional JSON object string of additional frontmatter keys.",
					},
				},
				"required": []string{"concept_id", "type"},
			},
		},
		{
			Name:        "memory_append_log",
			Description: "Append an activity entry to a Star Memory profile's daily log.",
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"profile_id": profileIDProperty,
					"action": map[string]any{
						"type":        "string",
						"description": "Short action label (e.g. write, update, review).",
					},
					"detail": map[string]any{
						"type":        "string",
						"description": "Concise summary of the logged activity.",
					},
				},
				"required": []string{"action", "detail"},
			},
		},
	}
}
