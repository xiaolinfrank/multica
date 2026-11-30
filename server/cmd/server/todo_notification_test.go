package main

import (
	"context"
	"fmt"
	"testing"
	"time"

	"github.com/multica-ai/multica/server/internal/events"
	"github.com/multica-ai/multica/server/internal/testutil"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

// A comment that already delivered todo_assigned to an @mentioned member must
// not also deliver `mentioned` (or `new_comment`) for the same comment.
func TestCommentTodoAssignedSuppressesMentionedNotification(t *testing.T) {
	ctx := context.Background()
	fx := testutil.New(testPool, testWorkspaceID, testUserID)
	seq := fmt.Sprintf("%d", time.Now().UnixNano())
	recipientID := fx.User(t, "Todo mention "+seq, "todo-mention-"+seq+"@multica.ai")
	fx.Member(t, testWorkspaceID, recipientID, "member")
	issueID := fx.Issue(t, "Todo mention notification issue")
	commentID := fx.Comment(t, issueID, "placeholder")
	t.Cleanup(func() {
		_, _ = testPool.Exec(context.Background(),
			`DELETE FROM inbox_item WHERE workspace_id = $1 AND recipient_id = $2`, testWorkspaceID, recipientID)
	})

	content := fmt.Sprintf("[@Peer](mention://member/%s) please confirm", recipientID)
	counts := func(withTodoAssigned bool) map[string]int {
		bus := events.New()
		registerNotificationListeners(bus, db.New(testPool))
		payload := map[string]any{
			"comment": map[string]any{
				"id": commentID, "issue_id": issueID, "content": content, "author_type": "member",
			},
			"issue_title":  "Todo mention notification issue",
			"issue_status": "todo",
		}
		if withTodoAssigned {
			payload["todo_assigned_member_ids"] = []string{recipientID}
		}
		bus.Publish(events.Event{
			Type: protocol.EventCommentCreated, WorkspaceID: testWorkspaceID,
			ActorType: "member", ActorID: testUserID, Payload: payload,
		})
		rows, err := testPool.Query(ctx,
			`SELECT type, count(*) FROM inbox_item WHERE workspace_id = $1 AND recipient_id = $2 GROUP BY type`,
			testWorkspaceID, recipientID)
		if err != nil {
			t.Fatal(err)
		}
		defer rows.Close()
		out := map[string]int{}
		for rows.Next() {
			var name string
			var n int
			if err := rows.Scan(&name, &n); err != nil {
				t.Fatal(err)
			}
			out[name] = n
		}
		_, _ = testPool.Exec(ctx, `DELETE FROM inbox_item WHERE workspace_id = $1 AND recipient_id = $2`,
			testWorkspaceID, recipientID)
		return out
	}

	withMention := counts(false)
	if withMention["mentioned"] != 1 || withMention["new_comment"] != 0 {
		t.Fatalf("plain mention notifications = %v, want one mentioned", withMention)
	}
	withTodo := counts(true)
	if withTodo["mentioned"] != 0 || withTodo["new_comment"] != 0 {
		t.Fatalf("mention also notified after todo_assigned: %v", withTodo)
	}
}
