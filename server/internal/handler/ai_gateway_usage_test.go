package handler

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/golang-jwt/jwt/v5"
	"github.com/google/uuid"

	"github.com/multica-ai/multica/server/internal/auth"
	"github.com/multica-ai/multica/server/internal/middleware"
	"github.com/multica-ai/multica/server/internal/service/aigateway"
	"github.com/multica-ai/multica/server/internal/testutil"
)

const (
	readMyUsage    = "/api/ai/usage/me"
	readAdminUsage = "/api/admin/ai-gateway/usage"
)

func gatewayUsageReadRouter(adminEmail string, now time.Time) http.Handler {
	h := *testHandler
	h.PATCache = nil
	h.AIGateway = aigateway.NewService(aigateway.Config{
		Enabled: true, AdminEmails: []string{adminEmail}, Metering: aigateway.MeteringConfig{Mode: "observe"},
	})
	h.AIGateway.Now = func() time.Time { return now }
	r := chi.NewRouter()
	r.Use(middleware.Auth(h.Queries, h.PATCache, nil, h.ValidateLocalSession))
	human := r.With(RequireHumanActor)
	human.Get(readMyUsage+"/summary", h.GetMyGatewaySummary)
	human.Get(readMyUsage+"/operations", h.GetMyGatewayOperations)
	human.Get(readMyUsage+"/operations/{usageOperationId}", h.GetMyGatewayOperations)
	human.Get(readAdminUsage+"/summary", h.GetAdminGatewaySummary)
	human.Get(readAdminUsage+"/operations", h.GetAdminGatewayOperations)
	human.Get(readAdminUsage+"/operations/{usageOperationId}", h.GetAdminGatewayOperations)
	human.Get(readAdminUsage, h.AdminGetAIGatewayUsage)
	r.With(middleware.RequireWorkspaceRoleFromURL(h.Queries, "id", "owner", "admin"), RequireHumanActor).
		Get("/api/workspaces/{id}/ai-usage/summary", h.GetWorkspaceGatewaySummary)
	return r
}

func gatewayUsageRead(t *testing.T, router http.Handler, path, pat string, session *http.Cookie, want int, out any) string {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	req := httptest.NewRequest(http.MethodGet, path, nil).WithContext(ctx)
	if session != nil {
		req.AddCookie(session)
	}
	if pat != "" {
		req.Header.Set("Authorization", "Bearer "+pat)
	}
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	if rec.Code != want {
		t.Fatalf("GET %s returned %d, want %d: %s", path, rec.Code, want, rec.Body.String())
	}
	if out != nil {
		if err := json.Unmarshal(rec.Body.Bytes(), out); err != nil {
			t.Fatalf("decode GET %s: %v", path, err)
		}
	}
	return rec.Body.String()
}

type gatewayUsageReadObject = map[string]any

type gatewayUsageReadPage struct {
	Items []struct {
		ID string `json:"operation_id"`
	} `json:"items"`
	Cursor       string   `json:"next_cursor"`
	ArchivedDays []string `json:"archived_days"`
}

func gatewayUsageReadBucket(t *testing.T, router http.Handler, path, pat string) gatewayUsageReadObject {
	t.Helper()
	var got struct{ Rows []gatewayUsageReadObject }
	gatewayUsageRead(t, router, path, pat, nil, http.StatusOK, &got)
	if len(got.Rows) != 1 {
		t.Fatalf("GET %s buckets = %v, want one", path, got.Rows)
	}
	return got.Rows[0]
}

func TestGatewayUsageReadScopes(t *testing.T) {
	owner, ownerEmail, _, ownerPAT := newAIGatewayTestUserAndPAT(t, "meter-read-owner")
	admin, _, _, adminPAT := newAIGatewayTestUserAndPAT(t, "meter-read-workspace-admin")
	member, _, _, memberPAT := newAIGatewayTestUserAndPAT(t, "meter-read-member")
	operator, operatorEmail, _, operatorPAT := newAIGatewayTestUserAndPAT(t, "meter-read-operator")
	ws := dbfx.Workspace(t, "Metering", "meter-"+uuid.NewString())
	otherWS := dbfx.Workspace(t, "Other metering", "meter-"+uuid.NewString())
	dbfx.Member(t, ws, owner, "owner")
	dbfx.Member(t, ws, admin, "admin")
	dbfx.Member(t, ws, member, "member")
	dbfx.Member(t, otherWS, member, "owner")

	at := time.Date(2003, time.April, 24, 12, 0, 0, 0, time.UTC)
	router := gatewayUsageReadRouter(operatorEmail, at)
	insertOperation := func(user string, workspace any, scene, service string, extra testutil.Cols) string {
		t.Helper()
		cols := testutil.Cols{"user_id": user, "workspace_id": workspace, "attribution": "personal",
			"accepted_at": at, "scene": scene, "service_type": service, "action": "test",
			"status": "completed", "delivery": "complete"}
		for name, value := range extra {
			cols[name] = value
		}
		if workspace != nil {
			cols["attribution"] = "workspace"
		}
		return dbfx.Insert(t, "ai_gateway_operation", cols)
	}
	llm := insertOperation(owner, ws, "star_chat", "llm", testutil.Cols{
		"key_digest": []byte("fixture-key"), "payload_digest": []byte("fixture-payload"), "selected_route": 1,
	})
	search := insertOperation(owner, nil, "direct", "search", nil)
	foreign := insertOperation(member, ws, "star_chat", "llm", nil)
	insertOperation(member, otherWS, "star_chat", "llm", nil)
	attemptID := dbfx.Insert(t, "ai_gateway_attempt", testutil.Cols{
		"operation_id": llm, "route_no": 1, "part_no": 1, "provider": "fixture-provider", "protocol": "openai",
		"status": "completed", "receipt_digest": []byte("fixture-receipt"),
	})
	for _, cols := range []testutil.Cols{
		{"subject_id": llm, "revision": 1, "quality": "reported", "total_tokens": 13},
		{"subject_id": llm, "revision": 2, "quality": "missing", "operator_id": operator},
		{"subject_id": attemptID, "revision": 1, "quality": "reported", "total_tokens": 7},
	} {
		evidence := uuid.New()
		cols["operation_id"], cols["evidence_key"], cols["reason"] = llm, evidence[:], "fixture"
		dbfx.InsertNoID(t, "ai_gateway_measurement", cols, "operation_id = $1 AND subject_id = $2 AND revision = $3",
			llm, cols["subject_id"], cols["revision"])
	}

	t.Run("personal operations", func(t *testing.T) {
		token, err := jwt.NewWithClaims(jwt.SigningMethodHS256, jwt.MapClaims{
			"sub": owner, "email": ownerEmail, "exp": time.Now().Add(time.Hour).Unix(),
		}).SignedString(auth.JWTSecret())
		if err != nil {
			t.Fatal(err)
		}
		session := &http.Cookie{Name: auth.AuthCookieName, Value: token}
		path := readMyUsage + "/operations"
		want := []string{llm, search}
		slices.Sort(want)
		slices.Reverse(want)
		var first, second, repeated gatewayUsageReadPage
		gatewayUsageRead(t, router, path+"?limit=1", "", session, 200, &first)
		if len(first.Items) != 1 || first.Items[0].ID != want[0] || first.Cursor == "" {
			t.Fatalf("first page = %+v, want %s and a cursor", first, want[0])
		}
		gatewayUsageRead(t, router, path+"?limit=1", ownerPAT, nil, 200, &repeated)
		if !slices.Equal(first.Items, repeated.Items) || repeated.Cursor != first.Cursor {
			t.Fatalf("repeat page = %+v, want %+v", repeated, first)
		}
		next := path + "?limit=1&cursor=" + url.QueryEscape(first.Cursor)
		gatewayUsageRead(t, router, next, ownerPAT, nil, 200, &second)
		if len(second.Items) != 1 || second.Items[0].ID != want[1] || second.Cursor != "" {
			t.Fatalf("second page = %+v, want %s and no cursor", second, want[1])
		}
		gatewayUsageRead(t, router, next+"&scene=star_chat", ownerPAT, nil, 400, nil)
		gatewayUsageRead(t, router, next, memberPAT, nil, 400, nil)
		for _, filter := range []string{"workspace_id=" + ws, "service_type=llm", "scene=star_chat"} {
			var filtered gatewayUsageReadPage
			gatewayUsageRead(t, router, path+"?"+filter, ownerPAT, nil, 200, &filtered)
			if len(filtered.Items) != 1 || filtered.Items[0].ID != llm {
				t.Fatalf("%s returned %+v, want only %s", filter, filtered.Items, llm)
			}
		}
		gatewayUsageRead(t, router, path+"?workspace_id="+otherWS, ownerPAT, nil, 403, nil)
		gatewayUsageRead(t, router, path+"/"+foreign, ownerPAT, nil, 404, nil)
		var own gatewayUsageReadObject
		gatewayUsageRead(t, router, path+"/"+llm, ownerPAT, nil, 200, &own)
		usage, ok := own["usage"].(map[string]any)
		if !ok || own["operation_id"] != llm || usage["quality"] != "missing" || usage["revision"] != float64(2) {
			t.Fatalf("own detail = %v, want latest missing measurement", own)
		}
		if _, ok := usage["total_tokens"]; ok {
			t.Errorf("missing measurement exposes total_tokens: %v", usage)
		}
		for _, key := range []string{"attempts", "revisions"} {
			if _, ok := own[key]; ok {
				t.Errorf("unexpected personal detail field %q in %v", key, own)
			}
		}
		var unmeasured gatewayUsageReadObject
		gatewayUsageRead(t, router, path+"/"+search, ownerPAT, nil, 200, &unmeasured)
		if value, present := unmeasured["usage"]; !present || value != nil {
			t.Fatalf("unmeasured operation usage = %v (present %t), want null", value, present)
		}
	})

	t.Run("operator detail and aggregates", func(t *testing.T) {
		path := readAdminUsage + "/operations/" + llm
		var detail struct {
			Keyed     bool
			Attempts  []gatewayUsageReadObject
			Revisions []gatewayUsageReadObject
		}
		body := gatewayUsageRead(t, router, path, operatorPAT, nil, 200, &detail)
		if !detail.Keyed || len(detail.Attempts) != 1 || detail.Attempts[0]["attempt_id"] != attemptID ||
			detail.Attempts[0]["has_receipt"] != true || detail.Attempts[0]["selected"] != true {
			t.Fatalf("operator attempt detail = %+v", detail)
		}
		if len(detail.Revisions) != 3 || !slices.ContainsFunc(detail.Revisions, func(row gatewayUsageReadObject) bool {
			return row["subject_id"] == llm && row["revision"] == float64(2) && row["operator_id"] == operator
		}) || !slices.ContainsFunc(detail.Revisions, func(row gatewayUsageReadObject) bool {
			return row["subject_id"] == llm && row["revision"] == float64(1) && row["total_tokens"] == float64(13)
		}) {
			t.Fatalf("operator correction history = %v", detail.Revisions)
		}
		for _, key := range []string{"key_digest", "payload_digest", "receipt_digest", "evidence_key", "evidence_digest"} {
			if strings.Contains(body, `"`+key+`"`) {
				t.Errorf("operator response exposes %q", key)
			}
		}
		var listed gatewayUsageReadPage
		gatewayUsageRead(t, router, readAdminUsage+"/operations?user_id="+member+"&workspace_id="+ws,
			operatorPAT, nil, 200, &listed)
		if len(listed.Items) != 1 || listed.Items[0].ID != foreign {
			t.Fatalf("operator operations = %+v, want only %s", listed, foreign)
		}
		own := gatewayUsageReadBucket(t, router, readMyUsage+"/summary?grain=total", ownerPAT)
		if tokens, present := own["total_tokens"]; own["request_count"] != float64(2) || own["pending_count"] != float64(2) || !present || tokens != nil {
			t.Fatalf("personal bucket = %v, want two pending requests and null tokens", own)
		}
		adminUser := gatewayUsageReadBucket(t, router, readAdminUsage+"/summary?grain=total&user_id="+member, operatorPAT)
		if adminUser["request_count"] != float64(2) {
			t.Fatalf("operator user bucket = %v, want both workspace requests for %s", adminUser, member)
		}
		upstream := gatewayUsageReadBucket(t, router, readAdminUsage+"/summary?grain=total&scope=upstream&group_by=provider&user_id="+owner, operatorPAT)
		if upstream["request_count"] != float64(1) || upstream["total_tokens"] != float64(7) || upstream["provider"] != "fixture-provider" {
			t.Fatalf("upstream bucket = %v, want one provider attempt with seven tokens", upstream)
		}
		gatewayUsageRead(t, router, path, adminPAT, nil, 403, nil)
		gatewayUsageRead(t, router, readAdminUsage+"/summary", ownerPAT, nil, 403, nil)
		gatewayUsageRead(t, router, readMyUsage+"/summary?scope=upstream", ownerPAT, nil, 400, nil)
		gatewayUsageRead(t, router, readMyUsage+"/summary?user_id="+member, ownerPAT, nil, 403, nil)
	})

	t.Run("workspace role and filters", func(t *testing.T) {
		path := "/api/workspaces/" + ws + "/ai-usage/summary"
		for _, pat := range []string{ownerPAT, adminPAT} {
			bucket := gatewayUsageReadBucket(t, router, path+"?grain=total&user_id="+member+"&group_by=user_id,workspace_id", pat)
			if bucket["request_count"] != float64(1) || bucket["user_id"] != member || bucket["workspace_id"] != ws {
				t.Fatalf("workspace member bucket = %v, want one request for %s in %s", bucket, member, ws)
			}
		}
		gatewayUsageRead(t, router, path+"?user_id="+member, memberPAT, nil, 403, nil)
		gatewayUsageRead(t, router, path+"?workspace_id="+otherWS, ownerPAT, nil, 403, nil)
		gatewayUsageRead(t, router, path, operatorPAT, nil, 404, nil)
		gatewayUsageRead(t, router, "/api/workspaces/bad-id/ai-usage/summary", ownerPAT, nil, 400, nil)
	})

	t.Run("invalid requests", func(t *testing.T) {
		path := readMyUsage + "/operations"
		gatewayUsageRead(t, router, path, "", nil, 401, nil)
		for _, suffix := range []string{"/bad-id", "?user_id=bad-id", "?workspace_id=bad-id", "?from=invalid",
			"?from=2003-04-25&to=2003-04-24", "?from=2001-01-01&to=2003-01-01", "?cursor=invalid", "?limit=0"} {
			gatewayUsageRead(t, router, path+suffix, ownerPAT, nil, 400, nil)
		}
	})
}

func TestGatewayUsageReadArchivedCompatibility(t *testing.T) {
	user, email, _, pat := newAIGatewayTestUserAndPAT(t, "meter-read-archive")
	day := time.Date(2001, time.August, 17, 0, 0, 0, 0, time.UTC)
	live := day.AddDate(0, 0, 1)
	router := gatewayUsageReadRouter(email, day.AddDate(0, 0, 364))
	date, next := day.Format(time.DateOnly), live.Format(time.DateOnly)
	dbfx.InsertNoID(t, "ai_gateway_usage_day", testutil.Cols{
		"utc_day": date, "archived_at": live, "archive_digest": []byte("fixture-archive"),
	}, "utc_day = $1", date)
	for _, scope := range []string{"legacy", "user"} {
		dbfx.Insert(t, "ai_gateway_usage_rollup", testutil.Cols{
			"grain": "day", "period_start": date, "scope": scope, "user_id": user, "attribution": "personal",
			"scene": "direct", "service_type": "llm", "action": "test", "model": "fixture", "provider": "",
			"request_count": 2, "completed_count": 2, "failed_count": 0, "interrupted_count": 0, "pending_count": 0,
			"last_used_at": day.Add(time.Hour), "input_tokens": 20, "output_tokens": 10, "total_tokens": 30,
		})
	}
	for _, row := range []struct {
		service string
		at      time.Time
		in, out int
	}{
		{"llm", day.Add(-time.Second), 100, 100},
		{"llm", live, 3, 2},
		{"asr", day.Add(2 * time.Hour), 0, 0},
		{"tts", day.Add(3 * time.Hour), 0, 0},
	} {
		dbfx.Insert(t, "ai_gateway_usage_log", testutil.Cols{
			"user_id": user, "service_type": row.service, "created_at": row.at, "status_code": 200,
			"prompt_tokens": row.in, "completion_tokens": row.out, "total_tokens": row.in + row.out,
		})
	}

	var page gatewayUsageReadPage
	window := "?from=" + date + "&to=" + next
	gatewayUsageRead(t, router, readMyUsage+"/operations"+window, pat, nil, 200, &page)
	if len(page.Items) != 0 || !slices.Equal(page.ArchivedDays, []string{date}) {
		t.Fatalf("archived page = %+v, want empty details and marker for %s", page, date)
	}
	bucket := gatewayUsageReadBucket(t, router, readMyUsage+"/summary"+window+"&grain=total", pat)
	if bucket["request_count"] != float64(2) || bucket["total_tokens"] != float64(30) {
		t.Fatalf("archived bucket = %v, want two requests and 30 tokens", bucket)
	}
	gatewayUsageRead(t, router, readMyUsage+"/summary?from="+date+"T12:00:00Z&to="+next, pat, nil, 409, nil)

	var legacy adminAIGatewayUsageResponse
	gatewayUsageRead(t, router, readAdminUsage+"?days=365", pat, nil, 200, &legacy)
	if legacy.Days != 365 || legacy.Since != day.Format(time.RFC3339) {
		t.Fatalf("legacy interval = %d days since %s, want 365 days since %s", legacy.Days, legacy.Since, day)
	}
	for _, row := range legacy.Users {
		if row.UserID == user {
			if row.RequestCount != 5 || row.PromptTokens != 23 || row.CompletionTokens != 12 || row.TotalTokens != 35 {
				t.Fatalf("legacy fixture row = %+v, want archived LLM, live LLM and both speech requests", row)
			}
			if row.LastUsedAt == nil {
				t.Fatal("legacy fixture row omitted last_used_at")
			}
			lastUsed, err := time.Parse(time.RFC3339, *row.LastUsedAt)
			if err != nil || !lastUsed.Equal(live) {
				t.Fatalf("legacy last_used_at = %q, want %s", *row.LastUsedAt, live)
			}
			return
		}
	}
	t.Fatal("legacy response omitted the fixture user")
}
