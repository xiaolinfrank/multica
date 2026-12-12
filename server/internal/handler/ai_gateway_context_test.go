package handler

import (
	"net/http"
	"testing"
	"time"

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
	if !ok || got.Scene != "issue_run" || proof.Scene != got.Scene || proof.WorkspaceID != parseUUID(ws) {
		t.Fatal("missing authenticated run context")
	}
	if _, ok = aimeter.VerifyProof(got.Proof, ingestionSecret, "", parseUUID(owner), now.Add(10*time.Minute)); ok {
		t.Fatal("accepted expired context")
	}
	unrelated := dbfx.Task(t, agent, testutil.Cols{"runtime_id": runtime, "issue_id": issue, "status": "completed", "initiator_user_id": testUserID})
	call(owner, unrelated).Want(403)
	h.AIGateway.Config.Metering = aigateway.MeteringConfig{}
	call(owner, run).Want(503)
}
