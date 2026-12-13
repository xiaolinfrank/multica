package handler

import (
	"io"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/multica-ai/multica/server/internal/service/aigateway"
	"github.com/multica-ai/multica/server/internal/service/aimeter"
	"github.com/multica-ai/multica/server/internal/testutil"
)

func TestTaskGatewayUsageContext(t *testing.T) {
	ws, agent, owner, runtime := taskReadFixture(t)
	issue := dbfx.Issue(t, "Meter run", testutil.Cols{"workspace_id": ws})
	run := dbfx.Task(t, agent, testutil.Cols{"runtime_id": runtime, "issue_id": issue, "status": "completed", "initiator_user_id": owner})
	h, _ := withAIGatewayService(t, ingestionConfig(""))
	now := h.AIGateway.CurrentTime()
	h.AIGateway.Now = func() time.Time { return now }
	call := func(caller, runID string) *testutil.Response {
		req := testutil.WithURLParams(testutil.WithHeaders(testutil.JSONRequest(http.MethodPost, "/api/tasks/"+runID+"/ai-usage-context", nil),
			"X-Workspace-ID", ws, "X-User-ID", caller), "taskId", runID)
		return testutil.Call(t, cockpitHandler(h.TaskGatewayUsageContext), req)
	}
	var got struct {
		Proof string `json:"usage_context"`
		Scene string `json:"scene"`
	}
	call(owner, run).Want(200).JSON(&got)
	proof, ok := aimeter.VerifyProof(got.Proof, ingestionSecret, "", parseUUID(owner), now)
	if !ok || got.Scene != "issue_run" || proof.TaskID != run || proof.Scene != got.Scene || proof.WorkspaceID != parseUUID(ws) {
		t.Fatal("missing authenticated run context")
	}
	if _, ok = aimeter.VerifyProof(got.Proof, ingestionSecret, "", parseUUID(owner), now.Add(10*time.Minute)); ok {
		t.Fatal("accepted expired context")
	}
	unrelated := dbfx.Task(t, agent, testutil.Cols{"runtime_id": runtime, "issue_id": issue, "status": "completed", "initiator_user_id": testUserID})
	call(owner, unrelated).Want(403)
	shared := dbfx.Task(t, agent, testutil.Cols{"runtime_id": runtime, "issue_id": issue, "status": "running", "initiator_user_id": testUserID})
	call(owner, shared).Want(200).JSON(&got)
	if got.Scene != "issue_run" {
		t.Fatal("a delegated run lost its scene")
	}
	otherRuntime := dbfx.Runtime(t, "Another device", testutil.Cols{"workspace_id": ws, "owner_id": testUserID})
	otherRun := dbfx.Task(t, agent, testutil.Cols{"runtime_id": otherRuntime, "status": "running", "initiator_user_id": testUserID})
	call(owner, otherRun).Want(403)
	rule := dbfx.Insert(t, "autopilot", testutil.Cols{"workspace_id": ws, "title": "Scheduled task", "assignee_id": agent,
		"execution_mode": "run_only", "created_by_type": "member", "created_by_id": testUserID})
	execution := dbfx.Insert(t, "autopilot_run", testutil.Cols{"autopilot_id": rule, "source": "manual", "status": "running"})
	automated := dbfx.Task(t, agent, testutil.Cols{"runtime_id": runtime, "autopilot_run_id": execution, "status": "running"})
	call(owner, automated).Want(200).JSON(&got)
	automatic, ok := aimeter.VerifyProof(got.Proof, ingestionSecret, "", parseUUID(owner), now)
	if !ok || automatic.TaskID != automated || automatic.Scene != "automation" || automatic.UserID != parseUUID(owner) {
		t.Fatal("automation must not change the authenticated account")
	}
	h.AIGateway.Config.Metering = aigateway.MeteringConfig{}
	call(owner, run).Want(503)
}

func TestGatewayIngestionTaskScope(t *testing.T) {
	caller := newIngestionCaller(t)
	ws := dbfx.Workspace(t, "Scope", "scope-"+uuid.NewString())
	other := dbfx.Workspace(t, "Other scope", "scope-"+uuid.NewString())
	dbfx.Cleanup(t, "DELETE FROM search_index_change WHERE workspace_id=$1", ws)
	dbfx.Member(t, ws, caller.id, "owner")
	dbfx.Member(t, ws, testUserID, "member")
	dbfx.Member(t, other, caller.id, "member")
	runtime := dbfx.Runtime(t, "Scope", testutil.Cols{"workspace_id": ws, "owner_id": caller.id})
	agent := dbfx.Agent(t, "Scope", runtime, testutil.Cols{"workspace_id": ws, "owner_id": caller.id})
	issue := dbfx.Issue(t, "Scope", testutil.Cols{"workspace_id": ws})
	run := func(initiator string) string {
		return dbfx.Task(t, agent, testutil.Cols{"runtime_id": runtime, "issue_id": issue, "status": "completed", "initiator_user_id": initiator})
	}
	one, two, unrelated := run(caller.id), run(caller.id), run(testUserID)
	chat := func(creator string) string {
		session := dbfx.ChatSession(t, agent, testutil.Cols{"workspace_id": ws, "creator_id": creator})
		return dbfx.Task(t, agent, testutil.Cols{"runtime_id": runtime, "chat_session_id": session, "status": "completed"})
	}
	private, own := chat(testUserID), chat(caller.id)
	var calls atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		assertIngestionUpstreamHeaders(t, r)
		w.Header().Set(gatewayTaskHeader, "spoofed")
		w.Header().Set("X-Workspace-ID", "spoofed")
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, ingestionEmbedReply)
	}))
	defer upstream.Close()
	h, router := withAIGatewayService(t, ingestionConfig(upstream.URL))
	request := func(workspace, task, key string) *http.Request {
		r := caller.request(t.Context(), ingestionEmbedding, ingestionEmbedBody, key)
		if workspace != "" {
			r.Header.Set("X-Workspace-ID", workspace)
		}
		r.Header.Set(gatewayTaskHeader, task)
		r.Header.Set("X-BayClaw-Scene", "automation")
		return r
	}
	call := func(r *http.Request, status int, code string) string {
		t.Helper()
		rec := serveIngestion(router, r)
		if rec.Header().Get(gatewayTaskHeader) != "" || rec.Header().Get("X-Workspace-ID") != "" {
			t.Fatal("unexpected scope in gateway response")
		}
		return assertIngestionStatus(t, rec, status, code)
	}
	checkScene := func(id, expected string) {
		t.Helper()
		var scene, attribution, workspace string
		ingestionNoError(t, testPool.QueryRow(t.Context(),
			"SELECT scene, attribution, workspace_id::text FROM ai_gateway_operation WHERE user_id=$1 AND id=$2", caller.id, id).
			Scan(&scene, &attribution, &workspace))
		ingestionEqual(t, "scene", expected, scene)
		ingestionEqual(t, "attribution", "verified", attribution)
		ingestionEqual(t, "workspace", ws, workspace)
	}
	const key = "one-task-operation"
	call(request("", one, key), 400, "invalid_usage_context")
	call(request(ws, "invalid", key), 400, "")
	call(request(other, one, key), 404, "")
	call(request(ws, private, key), 404, "")
	call(request(ws, unrelated, key), 403, "usage_forbidden")
	duplicate := request(ws, one, key)
	duplicate.Header.Add(gatewayTaskHeader, one)
	call(duplicate, 400, "invalid_usage_context")
	mixed := request(ws, one, key)
	mixed.Header.Set(ingestionContext, "conflicting")
	call(mixed, 400, "invalid_usage_context")
	ingestionEqual(t, "invalid dispatches", int32(0), calls.Load())

	id := call(request(ws, one, key), 200, "")
	checkScene(id, "issue_run")
	ingestionEqual(t, "replay", id, call(request(ws, one, key), 409, "operation_finished"))
	call(request(ws, two, key), 409, "idempotency_conflict")
	proof, err := aimeter.SignProof(ingestionSecret, aimeter.Proof{
		UserID: parseUUID(caller.id), WorkspaceID: parseUUID(ws), TaskID: one,
		Scene: "issue_run", Expires: h.AIGateway.CurrentTime().Add(time.Minute).Unix(),
	})
	ingestionNoError(t, err)
	signed := caller.request(t.Context(), ingestionEmbedding, ingestionEmbedBody, key)
	signed.Header.Set(ingestionContext, proof)
	ingestionEqual(t, "signed retry", id, call(signed, 409, "operation_finished"))
	h.AIGateway.Config.Metering = aigateway.MeteringConfig{Mode: "observe"}
	checkScene(call(request(ws, own, ""), 200, ""), "chat")
	dbfx.Exec(t, "DELETE FROM member WHERE workspace_id=$1 AND user_id=$2", ws, caller.id)
	call(request(ws, own, ""), 403, "workspace_forbidden")
	ingestionEqual(t, "dispatches", int32(2), calls.Load())
	assertIngestionCounts(t, caller, ingestionCounts{2, 2, 4, 2})
}
