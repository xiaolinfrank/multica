package handler

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/multica-ai/multica/server/internal/events"
	"github.com/multica-ai/multica/server/internal/inbox"
	"github.com/multica-ai/multica/server/internal/logger"
	"github.com/multica-ai/multica/server/internal/projectaccess"
	"github.com/multica-ai/multica/server/internal/service"
	"github.com/multica-ai/multica/server/internal/util"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/dbid"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

// Team todos (BayClaw fork): a workspace-shared hand-off ledger. The rules in
// this file are the authoritative implementation of the design contract:
//   - assignees are non-guest human members only;
//   - visibility=private belongs to the human creator and nobody else;
//   - agents may create/read/update their own open items, but never complete
//     or reopen a human's todo, and never promote one to an issue.

const (
	todoStatusOpen      = "open"
	todoStatusDone      = "done"
	todoStatusCancelled = "cancelled"

	todoVisibilityWorkspace = "workspace"
	todoVisibilityPrivate   = "private"

	todoSourceManual         = "manual"
	todoSourceCommentMention = "comment_mention"
	todoSourceAgentCLI       = "agent_cli"

	todoDefaultLimit       = 50
	todoMaxLimit           = 200
	todoMaxTitleLen        = 300
	todoMaxSubtasks        = 100
	todoMaxTags            = 100
	todoMaxTagLen          = 80
	todoMaxSubtaskTitleLen = 300
	todoMaxAssignees       = 50
)

var todoPriorities = map[string]bool{
	"none": true, "low": true, "medium": true, "high": true, "urgent": true,
}

var todoSourceTypes = map[string]bool{
	"manual": true, "comment_mention": true, "issue_action": true,
	"meeting": true, "chat": true, "agent_cli": true,
}

type TodoAssigneeResponse struct {
	UserID          string  `json:"user_id"`
	CompletedAt     *string `json:"completed_at"`
	CompletedByType *string `json:"completed_by_type"`
	CompletedByID   *string `json:"completed_by_id"`
}

type TodoSubtask struct {
	ID    string `json:"id"`
	Title string `json:"title"`
	Done  bool   `json:"done"`
}

type TodoItemResponse struct {
	Number                 int32                  `json:"number"`
	Code                   string                 `json:"code"`
	DueTime                *string                `json:"due_time"`
	RemindAt               *string                `json:"remind_at"`
	Recurrence             string                 `json:"recurrence"`
	Subtasks               []TodoSubtask          `json:"subtasks"`
	Tags                   []string               `json:"tags"`
	NextTodo               *TodoItemResponse      `json:"next_todo,omitempty"`
	ID                     string                 `json:"id"`
	WorkspaceID            string                 `json:"workspace_id"`
	Title                  string                 `json:"title"`
	Notes                  string                 `json:"notes"`
	Status                 string                 `json:"status"`
	Priority               string                 `json:"priority"`
	DueDate                *string                `json:"due_date"`
	Position               float64                `json:"position"`
	Visibility             string                 `json:"visibility"`
	AssigneeUserID         string                 `json:"assignee_user_id"`
	AssigneeUserIDs        []string               `json:"assignee_user_ids"`
	Assignees              []TodoAssigneeResponse `json:"assignees"`
	CreatorType            string                 `json:"creator_type"`
	CreatorID              string                 `json:"creator_id"`
	SourceTaskID           *string                `json:"source_task_id"`
	CompletedByType        *string                `json:"completed_by_type"`
	CompletedByID          *string                `json:"completed_by_id"`
	CompletedAt            *string                `json:"completed_at"`
	SourceType             string                 `json:"source_type"`
	ProjectID              *string                `json:"project_id"`
	ModuleID               *string                `json:"module_id"`
	ModuleTitle            *string                `json:"module_title"`
	EffectiveProjectID     *string                `json:"effective_project_id"`
	LinkedIssueID          *string                `json:"linked_issue_id"`
	LinkedIssueIdent       *string                `json:"linked_issue_identifier"`
	LinkedIssueTitle       *string                `json:"linked_issue_title"`
	SourceCommentID        *string                `json:"source_comment_id"`
	LinkedMeetingID        *string                `json:"linked_meeting_id"`
	LinkedWorkItemID       *string                `json:"linked_work_item_id"`
	LinkedWorkItemCode     *string                `json:"linked_work_item_code"`
	LinkedWorkItemName     *string                `json:"linked_work_item_name"`
	LinkedCockpitNodeID    *string                `json:"linked_cockpit_node_id"`
	LinkedCockpitNodeCode  *string                `json:"linked_cockpit_node_code"`
	LinkedCockpitNodeName  *string                `json:"linked_cockpit_node_name"`
	LinkedCockpitNodeLevel *int                   `json:"linked_cockpit_node_level"`
	PromotedIssueID        *string                `json:"promoted_issue_id"`
	PromotedIssueIdent     *string                `json:"promoted_issue_identifier"`
	PromotedIssueTitle     *string                `json:"promoted_issue_title"`
	Revision               int64                  `json:"revision"`
	CreatedAt              string                 `json:"created_at"`
	UpdatedAt              string                 `json:"updated_at"`
}

type TodoSummaryResponse struct {
	MyOpen           int64 `json:"my_open"`
	MyOverdue        int64 `json:"my_overdue"`
	FromAgentsOpen   int64 `json:"from_agents_open"`
	AssignedByMeOpen int64 `json:"assigned_by_me_open"`
	WorkspaceOpen    int64 `json:"workspace_open"`
}

type ListTodosResponse struct {
	Todos   []TodoItemResponse  `json:"todos"`
	Total   int64               `json:"total"`
	HasMore bool                `json:"has_more"`
	Counts  TodoSummaryResponse `json:"counts"`
}

// todoRecord is the field set shared by the joined get/list rows, so both
// queries map through one response builder.
type todoRecord struct {
	Number                 int32
	DueTime                pgtype.Text
	RemindAt               pgtype.Timestamptz
	Recurrence             string
	Subtasks               []byte
	Tags                   []string
	ID                     pgtype.UUID
	WorkspaceID            pgtype.UUID
	Title                  string
	Notes                  string
	Status                 string
	Priority               string
	DueDate                pgtype.Date
	Position               float64
	Visibility             string
	AssigneeUserID         pgtype.UUID
	CreatorType            string
	CreatorID              pgtype.UUID
	SourceTaskID           pgtype.UUID
	CompletedByType        pgtype.Text
	CompletedByID          pgtype.UUID
	CompletedAt            pgtype.Timestamptz
	SourceType             string
	ProjectID              pgtype.UUID
	ModuleID               pgtype.UUID
	ModuleTitle            pgtype.Text
	LinkedIssueID          pgtype.UUID
	SourceCommentID        pgtype.UUID
	LinkedMeetingID        pgtype.UUID
	LinkedWorkItemID       pgtype.UUID
	LinkedWorkItemCode     pgtype.Text
	LinkedWorkItemName     pgtype.Text
	LinkedCockpitNodeID    pgtype.UUID
	LinkedCockpitNodeCode  pgtype.Text
	LinkedCockpitNodeName  pgtype.Text
	LinkedCockpitNodeLevel int32
	PromotedIssueID        pgtype.UUID
	Revision               int64
	CreatedAt              pgtype.Timestamptz
	UpdatedAt              pgtype.Timestamptz
	LinkedIssueNumber      pgtype.Int4
	LinkedIssueTitle       pgtype.Text
	EffectiveProjectID     pgtype.UUID
	PromotedIssueNumber    pgtype.Int4
	PromotedIssueTitle     pgtype.Text
}

func todoRecordFromGetRow(row db.GetTodoItemByIDRow) todoRecord {
	return todoRecord{
		ID: row.ID, WorkspaceID: row.WorkspaceID, Title: row.Title, Notes: row.Notes,
		Number: row.Number, DueTime: row.DueTime, RemindAt: row.RemindAt,
		Recurrence: row.Recurrence, Subtasks: row.Subtasks, Tags: row.Tags,
		Status: row.Status, Priority: row.Priority, DueDate: row.DueDate, Position: row.Position,
		Visibility: row.Visibility, AssigneeUserID: row.AssigneeUserID, CreatorType: row.CreatorType,
		CreatorID: row.CreatorID, SourceTaskID: row.SourceTaskID, CompletedByType: row.CompletedByType,
		CompletedByID: row.CompletedByID, CompletedAt: row.CompletedAt, SourceType: row.SourceType,
		ProjectID: row.ProjectID, ModuleID: row.ModuleID, ModuleTitle: row.ModuleTitle,
		LinkedIssueID: row.LinkedIssueID, SourceCommentID: row.SourceCommentID,
		LinkedMeetingID: row.LinkedMeetingID, LinkedWorkItemID: row.LinkedWorkItemID,
		LinkedWorkItemCode: row.LinkedWorkItemCode, LinkedWorkItemName: row.LinkedWorkItemName,
		LinkedCockpitNodeID: row.LinkedCockpitNodeID, LinkedCockpitNodeCode: row.LinkedCockpitNodeCode,
		LinkedCockpitNodeName: row.LinkedCockpitNodeName, LinkedCockpitNodeLevel: row.LinkedCockpitNodeLevel,
		PromotedIssueID: row.PromotedIssueID, Revision: row.Revision, CreatedAt: row.CreatedAt,
		UpdatedAt: row.UpdatedAt, LinkedIssueNumber: row.LinkedIssueNumber,
		LinkedIssueTitle: row.LinkedIssueTitle, EffectiveProjectID: row.EffectiveProjectID,
		PromotedIssueNumber: row.PromotedIssueNumber, PromotedIssueTitle: row.PromotedIssueTitle,
	}
}

func todoRecordFromListRow(row db.ListTodoItemsRow) todoRecord {
	return todoRecord{
		ID: row.ID, WorkspaceID: row.WorkspaceID, Title: row.Title, Notes: row.Notes,
		Number: row.Number, DueTime: row.DueTime, RemindAt: row.RemindAt,
		Recurrence: row.Recurrence, Subtasks: row.Subtasks, Tags: row.Tags,
		Status: row.Status, Priority: row.Priority, DueDate: row.DueDate, Position: row.Position,
		Visibility: row.Visibility, AssigneeUserID: row.AssigneeUserID, CreatorType: row.CreatorType,
		CreatorID: row.CreatorID, SourceTaskID: row.SourceTaskID, CompletedByType: row.CompletedByType,
		CompletedByID: row.CompletedByID, CompletedAt: row.CompletedAt, SourceType: row.SourceType,
		ProjectID: row.ProjectID, ModuleID: row.ModuleID, ModuleTitle: row.ModuleTitle,
		LinkedIssueID: row.LinkedIssueID, SourceCommentID: row.SourceCommentID,
		LinkedMeetingID: row.LinkedMeetingID, LinkedWorkItemID: row.LinkedWorkItemID,
		LinkedWorkItemCode: row.LinkedWorkItemCode, LinkedWorkItemName: row.LinkedWorkItemName,
		LinkedCockpitNodeID: row.LinkedCockpitNodeID, LinkedCockpitNodeCode: row.LinkedCockpitNodeCode,
		LinkedCockpitNodeName: row.LinkedCockpitNodeName, LinkedCockpitNodeLevel: row.LinkedCockpitNodeLevel,
		PromotedIssueID: row.PromotedIssueID, Revision: row.Revision, CreatedAt: row.CreatedAt,
		UpdatedAt: row.UpdatedAt, LinkedIssueNumber: row.LinkedIssueNumber,
		LinkedIssueTitle: row.LinkedIssueTitle, EffectiveProjectID: row.EffectiveProjectID,
		PromotedIssueNumber: row.PromotedIssueNumber, PromotedIssueTitle: row.PromotedIssueTitle,
	}
}

// todoRecordFromItem adapts a plain todo row when only the item is available
// (create/update/complete responses reload the joined row instead).
func todoRecordFromItem(item db.TodoItem) todoRecord {
	return todoRecord{
		ID: item.ID, WorkspaceID: item.WorkspaceID, Title: item.Title, Notes: item.Notes,
		Number: item.Number, DueTime: item.DueTime, RemindAt: item.RemindAt,
		Recurrence: item.Recurrence, Subtasks: item.Subtasks, Tags: item.Tags,
		Status: item.Status, Priority: item.Priority, DueDate: item.DueDate, Position: item.Position,
		Visibility: item.Visibility, AssigneeUserID: item.AssigneeUserID, CreatorType: item.CreatorType,
		CreatorID: item.CreatorID, SourceTaskID: item.SourceTaskID, CompletedByType: item.CompletedByType,
		CompletedByID: item.CompletedByID, CompletedAt: item.CompletedAt, SourceType: item.SourceType,
		ProjectID: item.ProjectID, ModuleID: item.ModuleID, LinkedIssueID: item.LinkedIssueID,
		SourceCommentID: item.SourceCommentID, LinkedMeetingID: item.LinkedMeetingID,
		LinkedWorkItemID: item.LinkedWorkItemID, LinkedCockpitNodeID: item.LinkedCockpitNodeID,
		PromotedIssueID: item.PromotedIssueID, Revision: item.Revision, CreatedAt: item.CreatedAt,
		UpdatedAt: item.UpdatedAt, EffectiveProjectID: item.ProjectID,
	}
}

func todoAssigneesFallback(rec todoRecord) []db.TodoItemAssignee {
	if !rec.AssigneeUserID.Valid {
		return nil
	}
	row := db.TodoItemAssignee{
		TodoID:      rec.ID,
		WorkspaceID: rec.WorkspaceID,
		UserID:      rec.AssigneeUserID,
		Position:    0,
	}
	if rec.Status == todoStatusDone {
		if rec.CompletedAt.Valid {
			row.CompletedAt = rec.CompletedAt
		} else {
			row.CompletedAt = rec.UpdatedAt
		}
		row.CompletedByType = rec.CompletedByType
		row.CompletedByID = rec.CompletedByID
	}
	return []db.TodoItemAssignee{row}
}

func todoResponseFromRecord(rec todoRecord, assignees []db.TodoItemAssignee, issuePrefix string) TodoItemResponse {
	if len(assignees) == 0 {
		assignees = todoAssigneesFallback(rec)
	}
	assigneeIDs := make([]string, len(assignees))
	assigneeResps := make([]TodoAssigneeResponse, len(assignees))
	for i, a := range assignees {
		uid := uuidToString(a.UserID)
		assigneeIDs[i] = uid
		assigneeResps[i] = TodoAssigneeResponse{
			UserID:          uid,
			CompletedAt:     timestampToNanoPtr(a.CompletedAt),
			CompletedByType: textToPtr(a.CompletedByType),
			CompletedByID:   uuidToPtr(a.CompletedByID),
		}
	}
	primaryAssignee := uuidToString(rec.AssigneeUserID)
	if len(assigneeIDs) > 0 {
		primaryAssignee = assigneeIDs[0]
	}
	resp := TodoItemResponse{
		Number:                rec.Number,
		DueTime:               textToPtr(rec.DueTime),
		RemindAt:              timestampToNanoPtr(rec.RemindAt),
		Recurrence:            rec.Recurrence,
		Subtasks:              decodeTodoSubtasks(rec.Subtasks),
		Tags:                  rec.Tags,
		ID:                    uuidToString(rec.ID),
		WorkspaceID:           uuidToString(rec.WorkspaceID),
		Title:                 rec.Title,
		Notes:                 rec.Notes,
		Status:                rec.Status,
		Priority:              rec.Priority,
		DueDate:               dateToPtr(rec.DueDate),
		Position:              rec.Position,
		Visibility:            rec.Visibility,
		AssigneeUserID:        primaryAssignee,
		AssigneeUserIDs:       assigneeIDs,
		Assignees:             assigneeResps,
		CreatorType:           rec.CreatorType,
		CreatorID:             uuidToString(rec.CreatorID),
		SourceTaskID:          uuidToPtr(rec.SourceTaskID),
		CompletedByType:       textToPtr(rec.CompletedByType),
		CompletedByID:         uuidToPtr(rec.CompletedByID),
		CompletedAt:           timestampToNanoPtr(rec.CompletedAt),
		SourceType:            rec.SourceType,
		ProjectID:             uuidToPtr(rec.ProjectID),
		ModuleID:              uuidToPtr(rec.ModuleID),
		ModuleTitle:           textToPtr(rec.ModuleTitle),
		EffectiveProjectID:    uuidToPtr(rec.EffectiveProjectID),
		LinkedIssueID:         uuidToPtr(rec.LinkedIssueID),
		SourceCommentID:       uuidToPtr(rec.SourceCommentID),
		LinkedMeetingID:       uuidToPtr(rec.LinkedMeetingID),
		LinkedWorkItemID:      uuidToPtr(rec.LinkedWorkItemID),
		LinkedWorkItemCode:    textToPtr(rec.LinkedWorkItemCode),
		LinkedWorkItemName:    textToPtr(rec.LinkedWorkItemName),
		LinkedCockpitNodeID:   uuidToPtr(rec.LinkedCockpitNodeID),
		LinkedCockpitNodeCode: textToPtr(rec.LinkedCockpitNodeCode),
		LinkedCockpitNodeName: textToPtr(rec.LinkedCockpitNodeName),
		PromotedIssueID:       uuidToPtr(rec.PromotedIssueID),
		Revision:              rec.Revision,
		CreatedAt:             timestampToString(rec.CreatedAt),
		UpdatedAt:             timestampToString(rec.UpdatedAt),
	}
	if rec.Number > 0 {
		resp.Code = fmt.Sprintf("TD-%d", rec.Number)
	}
	if resp.Tags == nil {
		resp.Tags = []string{}
	}
	if rec.LinkedCockpitNodeID.Valid && rec.LinkedCockpitNodeLevel > 0 {
		lvl := int(rec.LinkedCockpitNodeLevel)
		resp.LinkedCockpitNodeLevel = &lvl
	}
	if rec.LinkedIssueNumber.Valid && issuePrefix != "" {
		id := issuePrefix + "-" + strconv.Itoa(int(rec.LinkedIssueNumber.Int32))
		resp.LinkedIssueIdent = &id
	}
	resp.LinkedIssueTitle = textToPtr(rec.LinkedIssueTitle)
	if rec.PromotedIssueNumber.Valid && issuePrefix != "" {
		id := issuePrefix + "-" + strconv.Itoa(int(rec.PromotedIssueNumber.Int32))
		resp.PromotedIssueIdent = &id
	}
	resp.PromotedIssueTitle = textToPtr(rec.PromotedIssueTitle)
	return resp
}

func (h *Handler) loadTodoAssigneesMap(ctx context.Context, wsUUID pgtype.UUID, todoIDs []pgtype.UUID) (map[[16]byte][]db.TodoItemAssignee, error) {
	out := make(map[[16]byte][]db.TodoItemAssignee, len(todoIDs))
	if len(todoIDs) == 0 {
		return out, nil
	}
	rows, err := h.Queries.ListTodoItemAssigneesByTodoIDs(ctx, db.ListTodoItemAssigneesByTodoIDsParams{
		WorkspaceID: wsUUID,
		TodoIds:     todoIDs,
	})
	if err != nil {
		return nil, err
	}
	for _, row := range rows {
		out[row.TodoID.Bytes] = append(out[row.TodoID.Bytes], row)
	}
	return out, nil
}

func (h *Handler) loadTodoAssignees(ctx context.Context, item db.TodoItem) ([]db.TodoItemAssignee, error) {
	rows, err := h.Queries.ListTodoItemAssignees(ctx, db.ListTodoItemAssigneesParams{
		WorkspaceID: item.WorkspaceID,
		TodoID:      item.ID,
	})
	if err != nil {
		return nil, err
	}
	if len(rows) == 0 {
		return todoAssigneesFallback(todoRecordFromItem(item)), nil
	}
	return rows, nil
}

func seedLegacyTodoAssigneeIfMissing(ctx context.Context, qtx *db.Queries, item db.TodoItem) ([]db.TodoItemAssignee, error) {
	rows, err := qtx.ListTodoItemAssignees(ctx, db.ListTodoItemAssigneesParams{
		WorkspaceID: item.WorkspaceID,
		TodoID:      item.ID,
	})
	if err != nil {
		return nil, err
	}
	if len(rows) > 0 || !item.AssigneeUserID.Valid {
		return rows, nil
	}
	var completedAt pgtype.Timestamptz
	var completedByType pgtype.Text
	var completedByID pgtype.UUID
	if item.Status == todoStatusDone {
		completedAt = item.CompletedAt
		if !completedAt.Valid {
			completedAt = item.UpdatedAt
		}
		completedByType = item.CompletedByType
		completedByID = item.CompletedByID
	}
	if err := qtx.SeedTodoItemAssignee(ctx, db.SeedTodoItemAssigneeParams{
		TodoID:          item.ID,
		WorkspaceID:     item.WorkspaceID,
		UserID:          item.AssigneeUserID,
		Position:        0,
		CompletedAt:     completedAt,
		CompletedByType: completedByType,
		CompletedByID:   completedByID,
	}); err != nil {
		return nil, err
	}
	return qtx.ListTodoItemAssignees(ctx, db.ListTodoItemAssigneesParams{
		WorkspaceID: item.WorkspaceID,
		TodoID:      item.ID,
	})
}

func todoAllAssigneesDone(assignees []db.TodoItemAssignee) bool {
	if len(assignees) == 0 {
		return false
	}
	for _, a := range assignees {
		if !a.CompletedAt.Valid {
			return false
		}
	}
	return true
}

func todoSummaryFromRow(row db.GetTodoSummaryRow) TodoSummaryResponse {
	return TodoSummaryResponse{
		MyOpen: row.MyOpen, MyOverdue: row.MyOverdue, FromAgentsOpen: row.FromAgentsOpen,
		AssignedByMeOpen: row.AssignedByMeOpen, WorkspaceOpen: row.WorkspaceOpen,
	}
}

// todoRequestContext is the authenticated caller resolved once per request.
type todoRequestContext struct {
	workspaceID string
	wsUUID      pgtype.UUID
	userID      string
	actorType   string
	actorID     string
	viewerUUID  pgtype.UUID
	member      db.Member
	prefix      string
}

// loadTodoRequestContext resolves the caller and rejects guests. Agents pass
// on their owner's membership row (task tokens stamp X-User-ID with it), which
// is exactly the membership the workspace middleware checked.
func (h *Handler) loadTodoRequestContext(w http.ResponseWriter, r *http.Request) (todoRequestContext, bool) {
	workspaceID := h.resolveWorkspaceID(r)
	if workspaceID == "" {
		writeError(w, http.StatusBadRequest, "workspace_id is required")
		return todoRequestContext{}, false
	}
	wsUUID, ok := parseUUIDOrBadRequest(w, workspaceID, "workspace_id")
	if !ok {
		return todoRequestContext{}, false
	}
	userID, ok := requireUserID(w, r)
	if !ok {
		return todoRequestContext{}, false
	}
	member, ok := h.workspaceMember(w, r, workspaceID)
	if !ok {
		return todoRequestContext{}, false
	}
	if projectaccess.IsGuestRole(member.Role) {
		writeError(w, http.StatusForbidden, "guests cannot access todos")
		return todoRequestContext{}, false
	}
	actorType, actorID := h.resolveActor(r, userID, workspaceID)
	return todoRequestContext{
		workspaceID: workspaceID,
		wsUUID:      wsUUID,
		userID:      userID,
		actorType:   actorType,
		actorID:     actorID,
		viewerUUID:  parseUUID(actorID),
		member:      member,
		prefix:      h.getIssuePrefix(r.Context(), wsUUID),
	}, true
}

func (c todoRequestContext) isHuman() bool { return c.actorType == "member" }
func (c todoRequestContext) isAdmin() bool {
	return roleAllowed(c.member.Role, "owner", "admin")
}

// todoVisibleTo is the row-level privacy rule: a private todo belongs to its
// human creator alone, whatever the workspace role.
func todoVisibleTo(item db.TodoItem, actorType, actorID string) bool {
	if item.Visibility != todoVisibilityPrivate {
		return true
	}
	return actorType == "member" && item.CreatorType == "member" && uuidToString(item.CreatorID) == actorID
}

func todoHasAssignee(assignees []db.TodoItemAssignee, actorID string) bool {
	for _, a := range assignees {
		if uuidToString(a.UserID) == actorID {
			return true
		}
	}
	return false
}

func todoIsCreatorOrAdmin(item db.TodoItem, actorType, actorID string, member db.Member) bool {
	if actorType != "member" {
		return false
	}
	if item.CreatorType == "member" && uuidToString(item.CreatorID) == actorID {
		return true
	}
	return roleAllowed(member.Role, "owner", "admin")
}

// todoEditableBy is the write rule: humans who are an assignee, the human
// creator or a workspace owner/admin; agents only their own still-open item.
func todoEditableBy(item db.TodoItem, assignees []db.TodoItemAssignee, actorType, actorID string, member db.Member) bool {
	if actorType == "agent" {
		return item.CreatorType == "agent" &&
			uuidToString(item.CreatorID) == actorID &&
			item.Status == todoStatusOpen
	}
	if todoHasAssignee(assignees, actorID) {
		return true
	}
	if item.CreatorType == "member" && uuidToString(item.CreatorID) == actorID {
		return true
	}
	return roleAllowed(member.Role, "owner", "admin")
}

// todoCompletableBy is narrower than todoEditableBy: every human with edit
// rights may complete or reopen, but no agent may.
func todoCompletableBy(item db.TodoItem, assignees []db.TodoItemAssignee, actorType, actorID string, member db.Member) bool {
	if actorType != "member" {
		return false
	}
	if todoHasAssignee(assignees, actorID) {
		return true
	}
	if item.CreatorType == "member" && uuidToString(item.CreatorID) == actorID {
		return true
	}
	return roleAllowed(member.Role, "owner", "admin")
}

func (h *Handler) publishTodoEvent(eventType string, ctx todoRequestContext, resp TodoItemResponse) {
	payload := map[string]any{
		"todo":            resp,
		"todo_id":         resp.ID,
		"project_id":      resp.EffectiveProjectID,
		"linked_issue_id": resp.LinkedIssueID,
	}
	event := events.Event{
		Type:        eventType,
		WorkspaceID: ctx.workspaceID,
		ActorType:   ctx.actorType,
		ActorID:     ctx.actorID,
		Payload:     payload,
	}
	// A private todo never reaches the workspace room: listeners.go routes a
	// MemberPrivateUserID event to that member's own connections only.
	if resp.Visibility == todoVisibilityPrivate {
		event.MemberPrivateUserID = resp.CreatorID
	}
	h.Bus.Publish(event)
}

// deliverTodoAssigned notifies an assignee. Best effort: the write already
// stands, and an inbox failure must not turn a successful create into a 500.
func (h *Handler) deliverTodoAssigned(ctx context.Context, item db.TodoItem, assigneeID pgtype.UUID, actorType, actorID string) {
	recipientID := uuidToString(assigneeID)
	if recipientID == "" || recipientID == actorID {
		return
	}
	detailsMap := map[string]string{
		"todo_id": uuidToString(item.ID),
	}
	if item.SourceCommentID.Valid {
		detailsMap["comment_id"] = uuidToString(item.SourceCommentID)
	}
	details, _ := json.Marshal(detailsMap)
	_, _, err := inbox.Deliver(ctx, h.Queries, h.Bus, inbox.Notification{Params: db.CreateInboxItemParams{
		ID:            dbid.NewV7(),
		WorkspaceID:   item.WorkspaceID,
		RecipientType: "member",
		RecipientID:   assigneeID,
		Type:          "todo_assigned",
		Severity:      "info",
		IssueID:       item.LinkedIssueID,
		Title:         item.Title,
		Body:          strToText(item.Notes),
		ActorType:     strToText(actorType),
		ActorID:       parseUUID(actorID),
		Details:       details,
	}})
	if err != nil {
		slog.Warn("todo_assigned notification failed",
			"todo_id", uuidToString(item.ID), "recipient_id", recipientID, "error", err)
	}
}

// deliverTodoCompleted notifies the human creator only; an agent creator gets
// no notification (Phase 1 does not wake agents or auto-comment).
func (h *Handler) deliverTodoCompleted(ctx context.Context, item db.TodoItem, actorType, actorID string) {
	if item.CreatorType != "member" {
		return
	}
	recipientID := uuidToString(item.CreatorID)
	if recipientID == "" || recipientID == actorID {
		return
	}
	details, _ := json.Marshal(map[string]string{
		"todo_id":           uuidToString(item.ID),
		"completed_by_type": actorType,
		"completed_by_id":   actorID,
	})
	_, _, err := inbox.Deliver(ctx, h.Queries, h.Bus, inbox.Notification{Params: db.CreateInboxItemParams{
		ID:            dbid.NewV7(),
		WorkspaceID:   item.WorkspaceID,
		RecipientType: "member",
		RecipientID:   item.CreatorID,
		Type:          "todo_completed",
		Severity:      "info",
		IssueID:       item.LinkedIssueID,
		Title:         item.Title,
		Body:          strToText(item.Notes),
		ActorType:     strToText(actorType),
		ActorID:       parseUUID(actorID),
		Details:       details,
	}})
	if err != nil {
		slog.Warn("todo_completed notification failed",
			"todo_id", uuidToString(item.ID), "recipient_id", recipientID, "error", err)
	}
}

// loadTodoRow loads one visible todo, answering 404 for missing, deleted,
// privately-hidden and private-project-hidden rows alike.
func (h *Handler) loadTodoRow(w http.ResponseWriter, r *http.Request, ctx todoRequestContext, id string) (db.TodoItem, bool) {
	var row db.GetTodoItemByIDRow
	var err error
	if number := parseTodoNumber(id); number.Valid {
		byNumber, lookupErr := h.Queries.GetTodoItemByNumber(r.Context(), db.GetTodoItemByNumberParams{
			WorkspaceID: ctx.wsUUID, Number: number.Int32,
		})
		row, err = db.GetTodoItemByIDRow(byNumber), lookupErr
	} else {
		todoUUID, ok := parseUUIDOrBadRequest(w, id, "todo id")
		if !ok {
			return db.TodoItem{}, false
		}
		row, err = h.Queries.GetTodoItemByID(r.Context(), db.GetTodoItemByIDParams{
			ID: todoUUID, WorkspaceID: ctx.wsUUID,
		})
	}
	if err != nil {
		if writeQueryCancellation(w, r, err) {
			return db.TodoItem{}, false
		}
		writeError(w, http.StatusNotFound, "todo not found")
		return db.TodoItem{}, false
	}
	item := todoItemFromGetRow(row)
	if !todoVisibleTo(item, ctx.actorType, ctx.actorID) {
		writeError(w, http.StatusNotFound, "todo not found")
		return db.TodoItem{}, false
	}
	hidden, ok := h.requestHiddenProjects(w, r, ctx.workspaceID)
	if !ok {
		return db.TodoItem{}, false
	}
	if !hidden.CanSeeProject(row.EffectiveProjectID) {
		writeError(w, http.StatusNotFound, "todo not found")
		return db.TodoItem{}, false
	}
	return item, true
}

func todoItemFromGetRow(row db.GetTodoItemByIDRow) db.TodoItem {
	return db.TodoItem{
		ID: row.ID, WorkspaceID: row.WorkspaceID, Title: row.Title, Notes: row.Notes,
		Number: row.Number, DueTime: row.DueTime, RemindAt: row.RemindAt,
		Recurrence: row.Recurrence, Subtasks: row.Subtasks, Tags: row.Tags,
		Status: row.Status, Priority: row.Priority, DueDate: row.DueDate, Position: row.Position,
		Visibility: row.Visibility, AssigneeUserID: row.AssigneeUserID, CreatorType: row.CreatorType,
		CreatorID: row.CreatorID, SourceTaskID: row.SourceTaskID, CompletedByType: row.CompletedByType,
		CompletedByID: row.CompletedByID, CompletedAt: row.CompletedAt, SourceType: row.SourceType,
		ProjectID: row.ProjectID, ModuleID: row.ModuleID, LinkedIssueID: row.LinkedIssueID,
		SourceCommentID: row.SourceCommentID, LinkedMeetingID: row.LinkedMeetingID,
		LinkedWorkItemID: row.LinkedWorkItemID, LinkedCockpitNodeID: row.LinkedCockpitNodeID,
		PromotedIssueID: row.PromotedIssueID, IdempotencyKey: row.IdempotencyKey, Revision: row.Revision,
		CreatedAt: row.CreatedAt, UpdatedAt: row.UpdatedAt, DeletedAt: row.DeletedAt,
	}
}

func effectiveTodoProject(candidates ...pgtype.UUID) pgtype.UUID {
	for _, id := range candidates {
		if id.Valid {
			return id
		}
	}
	return pgtype.UUID{}
}

// resolvedTodoOwnership is the single linked-ownership tuple a todo carries:
// platform Project/Module, the L3 work item, and the cockpit node it points at.
// Selecting any one target syncs the rest so the platform and cockpit sides
// never drift apart (see the spec's bidirectional ownership table).
type resolvedTodoOwnership struct {
	projectID     pgtype.UUID
	moduleID      pgtype.UUID
	workItemID    pgtype.UUID
	cockpitNodeID pgtype.UUID
}

func firstValidTodoUUID(candidates ...pgtype.UUID) pgtype.UUID {
	for _, id := range candidates {
		if id.Valid {
			return id
		}
	}
	return pgtype.UUID{}
}

// resolveCockpitNodeForProject finds the L1 cockpit row bound to a project,
// answering the zero UUID when the project has no cockpit branch.
func (h *Handler) resolveCockpitNodeForProject(ctx context.Context, wsUUID, projectID pgtype.UUID) pgtype.UUID {
	if !projectID.Valid {
		return pgtype.UUID{}
	}
	nodeID, err := h.Queries.GetCockpitNodeByProjectIDForTodo(ctx, db.GetCockpitNodeByProjectIDForTodoParams{
		WorkspaceID: wsUUID, ProjectID: projectID,
	})
	if err != nil {
		return pgtype.UUID{}
	}
	return nodeID
}

// resolveCockpitNodeForModule finds the L2 cockpit row bound to a module,
// answering the zero UUID when the module has no cockpit branch.
func (h *Handler) resolveCockpitNodeForModule(ctx context.Context, wsUUID, moduleID pgtype.UUID) pgtype.UUID {
	if !moduleID.Valid {
		return pgtype.UUID{}
	}
	node, err := h.Queries.GetCockpitNodeByModuleID(ctx, db.GetCockpitNodeByModuleIDParams{
		WorkspaceID: wsUUID, ModuleID: moduleID,
	})
	if err != nil {
		return pgtype.UUID{}
	}
	return node.ID
}

// ownershipFromCockpitNode maps a resolved cockpit node onto the 4-field tuple.
func (h *Handler) ownershipFromCockpitNode(node db.ResolveCockpitNodeForTodoByIDRow) resolvedTodoOwnership {
	return resolvedTodoOwnership{
		projectID:     node.ResolvedProjectID,
		moduleID:      node.ResolvedModuleID,
		workItemID:    node.ResolvedWorkItemID,
		cockpitNodeID: node.ID,
	}
}

// ownershipFromIssue inherits a todo's linked ownership from its issue, using
// the finest target the issue carries (work item -> module -> project) and
// resolving the matching cockpit node.
func (h *Handler) ownershipFromIssue(ctx context.Context, wsUUID pgtype.UUID, issue db.Issue) resolvedTodoOwnership {
	if issue.WorkItemID.Valid {
		node, err := h.Queries.ResolveCockpitNodeForTodoByID(ctx, db.ResolveCockpitNodeForTodoByIDParams{
			WorkspaceID: wsUUID, ID: issue.WorkItemID,
		})
		if err == nil {
			return resolvedTodoOwnership{
				projectID:     firstValidTodoUUID(node.ResolvedProjectID, issue.ProjectID),
				moduleID:      firstValidTodoUUID(node.ResolvedModuleID, issue.ModuleID),
				workItemID:    node.ID,
				cockpitNodeID: node.ID,
			}
		}
		return resolvedTodoOwnership{
			projectID:     issue.ProjectID,
			moduleID:      issue.ModuleID,
			workItemID:    issue.WorkItemID,
			cockpitNodeID: issue.WorkItemID,
		}
	}
	if issue.ModuleID.Valid {
		return resolvedTodoOwnership{
			projectID:     issue.ProjectID,
			moduleID:      issue.ModuleID,
			cockpitNodeID: h.resolveCockpitNodeForModule(ctx, wsUUID, issue.ModuleID),
		}
	}
	if issue.ProjectID.Valid {
		return resolvedTodoOwnership{
			projectID:     issue.ProjectID,
			cockpitNodeID: h.resolveCockpitNodeForProject(ctx, wsUUID, issue.ProjectID),
		}
	}
	return resolvedTodoOwnership{}
}

// ownershipProject resolves the project that gates access for an ownership
// tuple, filling legacy rows that store only a module/work item/cockpit node.
func (h *Handler) ownershipProject(ctx context.Context, wsUUID pgtype.UUID, ownership resolvedTodoOwnership) pgtype.UUID {
	if ownership.projectID.Valid {
		return ownership.projectID
	}
	if ownership.moduleID.Valid {
		if mod, err := h.Queries.GetModuleInWorkspace(ctx, db.GetModuleInWorkspaceParams{
			ID: ownership.moduleID, WorkspaceID: wsUUID,
		}); err == nil {
			return mod.ProjectID
		}
	}
	for _, nodeID := range []pgtype.UUID{ownership.cockpitNodeID, ownership.workItemID} {
		if !nodeID.Valid {
			continue
		}
		if node, err := h.Queries.ResolveCockpitNodeForTodoByID(ctx, db.ResolveCockpitNodeForTodoByIDParams{
			WorkspaceID: wsUUID, ID: nodeID,
		}); err == nil && node.ResolvedProjectID.Valid {
			return node.ResolvedProjectID
		}
	}
	return pgtype.UUID{}
}

// resolveTodoModule loads a workspace module and verifies the caller can see its project.
func (h *Handler) resolveTodoModule(w http.ResponseWriter, r *http.Request, ctx todoRequestContext, rawID string) (db.Module, bool) {
	modUUID, ok := parseUUIDOrBadRequest(w, rawID, "module_id")
	if !ok {
		return db.Module{}, false
	}
	mod, err := h.Queries.GetModuleInWorkspace(r.Context(), db.GetModuleInWorkspaceParams{
		ID: modUUID, WorkspaceID: ctx.wsUUID,
	})
	if err != nil {
		if writeQueryCancellation(w, r, err) {
			return db.Module{}, false
		}
		writeError(w, http.StatusNotFound, "module not found")
		return db.Module{}, false
	}
	if !h.requireProjectVisible(w, r, ctx.workspaceID, mod.ProjectID, http.StatusNotFound, "module not found") {
		return db.Module{}, false
	}
	return mod, true
}

// resolveTodoCockpitNode loads any level of cockpit_node (L1, L2, L3 work item,
// L4+) by UUID or node code, and checks private-project visibility along its
// ancestor chain.
func (h *Handler) resolveTodoCockpitNode(w http.ResponseWriter, r *http.Request, ctx todoRequestContext, rawRef, fieldName string) (db.ResolveCockpitNodeForTodoByIDRow, bool) {
	trimmed := strings.TrimSpace(rawRef)
	if trimmed == "" {
		writeError(w, http.StatusBadRequest, fieldName+" cannot be empty")
		return db.ResolveCockpitNodeForTodoByIDRow{}, false
	}
	var resolved db.ResolveCockpitNodeForTodoByIDRow
	if nodeUUID, err := util.ParseUUID(trimmed); err == nil {
		row, getErr := h.Queries.ResolveCockpitNodeForTodoByID(r.Context(), db.ResolveCockpitNodeForTodoByIDParams{
			WorkspaceID: ctx.wsUUID, ID: nodeUUID,
		})
		if getErr != nil {
			if writeQueryCancellation(w, r, getErr) {
				return db.ResolveCockpitNodeForTodoByIDRow{}, false
			}
			writeError(w, http.StatusNotFound, fieldName+" not found")
			return db.ResolveCockpitNodeForTodoByIDRow{}, false
		}
		resolved = row
	} else {
		row, getErr := h.Queries.ResolveCockpitNodeForTodoByCode(r.Context(), db.ResolveCockpitNodeForTodoByCodeParams{
			WorkspaceID: ctx.wsUUID, Code: trimmed,
		})
		if getErr != nil {
			if writeQueryCancellation(w, r, getErr) {
				return db.ResolveCockpitNodeForTodoByIDRow{}, false
			}
			writeError(w, http.StatusNotFound, fieldName+" not found")
			return db.ResolveCockpitNodeForTodoByIDRow{}, false
		}
		resolved = db.ResolveCockpitNodeForTodoByIDRow{
			ID: row.ID, Code: row.Code, Name: row.Name,
			ResolvedProjectID: row.ResolvedProjectID, ResolvedModuleID: row.ResolvedModuleID,
			ResolvedWorkItemID: row.ResolvedWorkItemID, Level: row.Level,
		}
	}
	if resolved.ResolvedProjectID.Valid {
		if !h.requireProjectVisible(w, r, ctx.workspaceID, resolved.ResolvedProjectID, http.StatusNotFound, fieldName+" not found") {
			return db.ResolveCockpitNodeForTodoByIDRow{}, false
		}
	}
	return resolved, true
}

// loadTodoResponse loads the joined identifiers and assignee state.
func loadTodoResponse(ctx context.Context, queries *db.Queries, item db.TodoItem, prefix string) (TodoItemResponse, error) {
	row, err := queries.GetTodoItemByID(ctx, db.GetTodoItemByIDParams{ID: item.ID, WorkspaceID: item.WorkspaceID})
	if err != nil {
		return TodoItemResponse{}, err
	}
	assignees, err := queries.ListTodoItemAssignees(ctx, db.ListTodoItemAssigneesParams{
		WorkspaceID: item.WorkspaceID,
		TodoID:      item.ID,
	})
	if err != nil {
		return TodoItemResponse{}, err
	}
	return todoResponseFromRecord(todoRecordFromGetRow(row), assignees, prefix), nil
}

func (h *Handler) respondTodo(w http.ResponseWriter, r *http.Request, ctx todoRequestContext, item db.TodoItem, status int, eventType string) bool {
	resp, err := loadTodoResponse(r.Context(), h.Queries, item, ctx.prefix)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to load todo")
		return false
	}
	if eventType != "" {
		h.publishTodoEvent(eventType, ctx, resp)
	}
	writeJSON(w, status, resp)
	return true
}

func (h *Handler) GetTodoSummary(w http.ResponseWriter, r *http.Request) {
	ctx, ok := h.loadTodoRequestContext(w, r)
	if !ok {
		return
	}
	hidden, ok := h.requestHiddenProjects(w, r, ctx.workspaceID)
	if !ok {
		return
	}
	row, err := h.Queries.GetTodoSummary(r.Context(), db.GetTodoSummaryParams{
		ViewerUserID: ctx.viewerUUID, WorkspaceID: ctx.wsUUID, HiddenProjectIds: hidden.Param(),
	})
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to load todo summary")
		return
	}
	writeJSON(w, http.StatusOK, todoSummaryFromRow(row))
}

func (h *Handler) ListTodos(w http.ResponseWriter, r *http.Request) {
	ctx, ok := h.loadTodoRequestContext(w, r)
	if !ok {
		return
	}
	hidden, ok := h.requestHiddenProjects(w, r, ctx.workspaceID)
	if !ok {
		return
	}
	q := r.URL.Query()

	status := q.Get("status")
	if status == "" {
		status = todoStatusOpen
	}
	var statusParam pgtype.Text
	switch status {
	case "all":
	case todoStatusOpen, todoStatusDone, todoStatusCancelled:
		statusParam = strToText(status)
	default:
		writeError(w, http.StatusBadRequest, "invalid status")
		return
	}

	var assigneeParam pgtype.UUID
	switch v := q.Get("assignee_user_id"); v {
	case "":
	case "me":
		assigneeParam = ctx.viewerUUID
	default:
		assigneeParam, ok = parseUUIDOrBadRequest(w, v, "assignee_user_id")
		if !ok {
			return
		}
	}

	var creatorTypeParam pgtype.Text
	if v := q.Get("creator_type"); v != "" {
		if v != "member" && v != "agent" {
			writeError(w, http.StatusBadRequest, "invalid creator_type")
			return
		}
		creatorTypeParam = strToText(v)
	}
	var creatorIDParam pgtype.UUID
	switch v := q.Get("creator_id"); v {
	case "":
	case "me":
		creatorIDParam = ctx.viewerUUID
	default:
		creatorIDParam, ok = parseUUIDOrBadRequest(w, v, "creator_id")
		if !ok {
			return
		}
	}
	var excludeAssigneeParam pgtype.UUID

	switch q.Get("view") {
	case "", "all":
	case "my":
		if !assigneeParam.Valid {
			assigneeParam = ctx.viewerUUID
		}
	case "assigned_by_me":
		creatorTypeParam = strToText(ctx.actorType)
		creatorIDParam = ctx.viewerUUID
		// "I assigned" excludes items I created for myself.
		excludeAssigneeParam = ctx.viewerUUID
	case "from_agents":
		creatorTypeParam = strToText("agent")
		if !assigneeParam.Valid {
			assigneeParam = ctx.viewerUUID
		}
	default:
		writeError(w, http.StatusBadRequest, "invalid view")
		return
	}

	var projectParam pgtype.UUID
	if v := q.Get("project_id"); v != "" {
		projectParam, ok = parseUUIDOrBadRequest(w, v, "project_id")
		if !ok {
			return
		}
	}
	var moduleParam pgtype.UUID
	if v := q.Get("module_id"); v != "" {
		moduleParam, ok = parseUUIDOrBadRequest(w, v, "module_id")
		if !ok {
			return
		}
	}
	var issueParam pgtype.UUID
	if v := q.Get("linked_issue_id"); v != "" {
		issue, ok := h.loadIssueForUser(w, r, v)
		if !ok {
			return
		}
		issueParam = issue.ID
	}
	var workItemParam pgtype.UUID
	if v := q.Get("linked_work_item_id"); v != "" {
		node, ok := h.resolveTodoCockpitNode(w, r, ctx, v, "linked_work_item_id")
		if !ok {
			return
		}
		workItemParam = node.ID
	}
	var cockpitNodeParam pgtype.UUID
	if v := q.Get("linked_cockpit_node_id"); v != "" {
		node, ok := h.resolveTodoCockpitNode(w, r, ctx, v, "linked_cockpit_node_id")
		if !ok {
			return
		}
		cockpitNodeParam = node.ID
	}
	var commentParam pgtype.UUID
	if v := q.Get("source_comment_id"); v != "" {
		commentParam, ok = parseUUIDOrBadRequest(w, v, "source_comment_id")
		if !ok {
			return
		}
	}
	var sourceTypeParam, priorityParam, visibilityParam pgtype.Text
	if v := q.Get("source_type"); v != "" {
		if !todoSourceTypes[v] {
			writeError(w, http.StatusBadRequest, "invalid source_type")
			return
		}
		sourceTypeParam = strToText(v)
	}
	if v := q.Get("priority"); v != "" {
		if !todoPriorities[v] {
			writeError(w, http.StatusBadRequest, "invalid priority")
			return
		}
		priorityParam = strToText(v)
	}
	switch v := q.Get("visibility"); v {
	case "", "all":
	case todoVisibilityWorkspace, todoVisibilityPrivate:
		visibilityParam = strToText(v)
	default:
		writeError(w, http.StatusBadRequest, "invalid visibility")
		return
	}
	var tagParam pgtype.Text
	if q.Has("tag") {
		tags, message := normalizeTodoTags([]string{q.Get("tag")})
		if message != "" {
			writeError(w, http.StatusBadRequest, message)
			return
		}
		tagParam = strToText(tags[0])
	}
	var qParam pgtype.Text
	var qNumber pgtype.Int4
	if v := strings.TrimSpace(q.Get("q")); v != "" {
		qParam = strToText(v)
		qNumber = parseTodoNumber(strings.TrimPrefix(v, "#"))
	}

	limit := todoDefaultLimit
	if v := q.Get("limit"); v != "" {
		n, err := strconv.Atoi(v)
		if err != nil || n < 1 {
			writeError(w, http.StatusBadRequest, "invalid limit")
			return
		}
		if n > todoMaxLimit {
			n = todoMaxLimit
		}
		limit = n
	}
	offset := 0
	if v := q.Get("offset"); v != "" {
		n, err := strconv.Atoi(v)
		if err != nil || n < 0 {
			writeError(w, http.StatusBadRequest, "invalid offset")
			return
		}
		offset = n
	}

	rows, err := h.Queries.ListTodoItems(r.Context(), db.ListTodoItemsParams{
		WorkspaceID: ctx.wsUUID, Status: statusParam, AssigneeUserID: assigneeParam,
		ExcludeAssigneeUserID: excludeAssigneeParam,
		CreatorType:           creatorTypeParam, CreatorID: creatorIDParam, ProjectID: projectParam,
		ModuleID: moduleParam, LinkedIssueID: issueParam, LinkedWorkItemID: workItemParam,
		LinkedCockpitNodeID: cockpitNodeParam, SourceCommentID: commentParam, SourceType: sourceTypeParam,
		Priority: priorityParam, Visibility: visibilityParam, Q: qParam, QNumber: qNumber, Tag: tagParam,
		ViewerUserID: ctx.viewerUUID, HiddenProjectIds: hidden.Param(),
		Limit: int32(limit), Offset: int32(offset),
	})
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to list todos")
		return
	}
	total, err := h.Queries.CountTodoItems(r.Context(), db.CountTodoItemsParams{
		WorkspaceID: ctx.wsUUID, Status: statusParam, AssigneeUserID: assigneeParam,
		ExcludeAssigneeUserID: excludeAssigneeParam,
		CreatorType:           creatorTypeParam, CreatorID: creatorIDParam, ProjectID: projectParam,
		ModuleID: moduleParam, LinkedIssueID: issueParam, LinkedWorkItemID: workItemParam,
		LinkedCockpitNodeID: cockpitNodeParam, SourceCommentID: commentParam, SourceType: sourceTypeParam,
		Priority: priorityParam, Visibility: visibilityParam, Q: qParam, QNumber: qNumber, Tag: tagParam,
		ViewerUserID: ctx.viewerUUID, HiddenProjectIds: hidden.Param(),
	})
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to count todos")
		return
	}
	summary, err := h.Queries.GetTodoSummary(r.Context(), db.GetTodoSummaryParams{
		ViewerUserID: ctx.viewerUUID, WorkspaceID: ctx.wsUUID, HiddenProjectIds: hidden.Param(),
	})
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to load todo summary")
		return
	}
	todoIDs := make([]pgtype.UUID, len(rows))
	for i, row := range rows {
		todoIDs[i] = row.ID
	}
	assigneesByTodo, err := h.loadTodoAssigneesMap(r.Context(), ctx.wsUUID, todoIDs)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to load todo assignees")
		return
	}
	todos := make([]TodoItemResponse, len(rows))
	for i, row := range rows {
		todos[i] = todoResponseFromRecord(todoRecordFromListRow(row), assigneesByTodo[row.ID.Bytes], ctx.prefix)
	}
	writeJSON(w, http.StatusOK, ListTodosResponse{
		Todos:   todos,
		Total:   total,
		HasMore: int64(offset+len(rows)) < total,
		Counts:  todoSummaryFromRow(summary),
	})
}

type createTodoRequest struct {
	todoDetailsInput
	Status              *string   `json:"status"`
	CompletedAt         *string   `json:"completed_at"`
	Silent              *bool     `json:"silent"`
	Title               string    `json:"title"`
	Notes               *string   `json:"notes"`
	AssigneeUserID      *string   `json:"assignee_user_id"`
	AssigneeUserIDs     *[]string `json:"assignee_user_ids"`
	Priority            *string   `json:"priority"`
	DueDate             *string   `json:"due_date"`
	Visibility          *string   `json:"visibility"`
	ProjectID           *string   `json:"project_id"`
	ModuleID            *string   `json:"module_id"`
	LinkedIssueID       *string   `json:"linked_issue_id"`
	SourceCommentID     *string   `json:"source_comment_id"`
	LinkedMeetingID     *string   `json:"linked_meeting_id"`
	LinkedWorkItemID    *string   `json:"linked_work_item_id"`
	LinkedCockpitNodeID *string   `json:"linked_cockpit_node_id"`
	SourceType          *string   `json:"source_type"`
	IdempotencyKey      *string   `json:"idempotency_key"`
}

func resolveSingleTodoAssignee(w http.ResponseWriter, ctx todoRequestContext, raw, fieldName string) (pgtype.UUID, bool) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "me" {
		if !ctx.isHuman() {
			writeError(w, http.StatusBadRequest, fieldName+" \"me\" is only valid for human members")
			return pgtype.UUID{}, false
		}
		return ctx.viewerUUID, true
	}
	return parseUUIDOrBadRequest(w, trimmed, fieldName)
}

func resolveTodoAssigneeList(w http.ResponseWriter, ctx todoRequestContext, rawList []string) ([]pgtype.UUID, bool) {
	if len(rawList) == 0 {
		writeError(w, http.StatusBadRequest, "at least one assignee is required")
		return nil, false
	}
	resolved := make([]pgtype.UUID, 0, len(rawList))
	seen := make(map[[16]byte]bool, len(rawList))
	for _, raw := range rawList {
		id, ok := resolveSingleTodoAssignee(w, ctx, raw, "assignee_user_ids")
		if !ok {
			return nil, false
		}
		if seen[id.Bytes] {
			continue
		}
		seen[id.Bytes] = true
		resolved = append(resolved, id)
	}
	if len(resolved) == 0 {
		writeError(w, http.StatusBadRequest, "at least one assignee is required")
		return nil, false
	}
	if len(resolved) > todoMaxAssignees {
		writeError(w, http.StatusBadRequest, "too many assignees (maximum 50)")
		return nil, false
	}
	return resolved, true
}

// todoAssignee validates the assignee is a non-guest member of the workspace.
func (h *Handler) todoAssignee(ctx context.Context, wsUUID pgtype.UUID, userID string) (db.Member, bool) {
	userUUID, err := util.ParseUUID(userID)
	if err != nil {
		return db.Member{}, false
	}
	member, err := h.Queries.GetMemberByUserAndWorkspace(ctx, db.GetMemberByUserAndWorkspaceParams{
		UserID: userUUID, WorkspaceID: wsUUID,
	})
	if err != nil || projectaccess.IsGuestRole(member.Role) {
		return db.Member{}, false
	}
	return member, true
}

// todoAssigneeCanSeeProject enforces the rule that a todo in a private project
// (directly or through its linked issue) may only be assigned to a project
// member.
func (h *Handler) todoAssigneeCanSeeProject(ctx context.Context, wsUUID, assigneeID, projectID pgtype.UUID) (bool, error) {
	if !projectID.Valid {
		return true, nil
	}
	project, err := h.Queries.GetProjectInWorkspace(ctx, db.GetProjectInWorkspaceParams{
		ID: projectID, WorkspaceID: wsUUID,
	})
	if err != nil {
		return false, err
	}
	if project.Visibility != projectaccess.VisibilityPrivate {
		return true, nil
	}
	hidden, err := projectaccess.ForPrincipals(ctx, h.Queries, wsUUID, assigneeID)
	if err != nil {
		return false, err
	}
	return hidden.CanSeeProject(projectID), nil
}

func parseUUIDChecked(s string) (pgtype.UUID, error) {
	return util.ParseUUID(s)
}

func (h *Handler) CreateTodo(w http.ResponseWriter, r *http.Request) {
	ctx, ok := h.loadTodoRequestContext(w, r)
	if !ok {
		return
	}
	var req createTodoRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	title := strings.TrimSpace(sanitizeNullBytes(req.Title))
	if title == "" {
		writeError(w, http.StatusBadRequest, "title is required")
		return
	}
	if utf8.RuneCountInString(title) > todoMaxTitleLen {
		writeError(w, http.StatusBadRequest, fmt.Sprintf("title must be %d characters or fewer", todoMaxTitleLen))
		return
	}

	details, message := req.todoDetailsInput.parse()
	if message != "" {
		writeError(w, http.StatusBadRequest, message)
		return
	}

	visibility := todoVisibilityWorkspace
	if req.Visibility != nil && *req.Visibility != "" {
		switch *req.Visibility {
		case todoVisibilityWorkspace, todoVisibilityPrivate:
			visibility = *req.Visibility
		default:
			writeError(w, http.StatusBadRequest, "invalid visibility")
			return
		}
	}
	if visibility == todoVisibilityPrivate && !ctx.isHuman() {
		writeError(w, http.StatusBadRequest, "agents cannot create private todos")
		return
	}

	priority := "none"
	if req.Priority != nil && *req.Priority != "" {
		if !todoPriorities[*req.Priority] {
			writeError(w, http.StatusBadRequest, "invalid priority")
			return
		}
		priority = *req.Priority
	}

	sourceType := todoSourceManual
	if req.SourceType != nil && *req.SourceType != "" {
		if !todoSourceTypes[*req.SourceType] {
			writeError(w, http.StatusBadRequest, "invalid source_type")
			return
		}
		sourceType = *req.SourceType
	}
	if !ctx.isHuman() && sourceType == todoSourceManual {
		sourceType = todoSourceAgentCLI
	}

	var dueDate pgtype.Date
	if req.DueDate != nil && *req.DueDate != "" {
		t, err := time.Parse("2006-01-02", *req.DueDate)
		if err != nil {
			writeError(w, http.StatusBadRequest, "due_date must be YYYY-MM-DD")
			return
		}
		dueDate = pgtype.Date{Time: t, Valid: true}
	}

	var linkedIssue *db.Issue
	var linkedIssueProject pgtype.UUID
	if req.LinkedIssueID != nil && *req.LinkedIssueID != "" {
		issue, ok := h.loadIssueForUser(w, r, *req.LinkedIssueID)
		if !ok {
			return
		}
		linkedIssue = &issue
		linkedIssueProject = issue.ProjectID
	}
	hasProject := req.ProjectID != nil && *req.ProjectID != ""
	hasModule := req.ModuleID != nil && *req.ModuleID != ""
	hasWorkItem := req.LinkedWorkItemID != nil && *req.LinkedWorkItemID != ""
	hasCockpitNode := req.LinkedCockpitNodeID != nil && *req.LinkedCockpitNodeID != ""

	var projectUUID pgtype.UUID
	if hasProject {
		projectUUID, ok = parseUUIDOrBadRequest(w, *req.ProjectID, "project_id")
		if !ok {
			return
		}
		project, err := h.Queries.GetProjectInWorkspace(r.Context(), db.GetProjectInWorkspaceParams{
			ID: projectUUID, WorkspaceID: ctx.wsUUID,
		})
		if err != nil {
			writeError(w, http.StatusBadRequest, "project not found")
			return
		}
		if !h.requireProjectVisible(w, r, ctx.workspaceID, project.ID, http.StatusNotFound, "project not found") {
			return
		}
	}
	var moduleUUID pgtype.UUID
	var module db.Module
	if hasModule {
		mod, resolved := h.resolveTodoModule(w, r, ctx, *req.ModuleID)
		if !resolved {
			return
		}
		if hasProject && projectUUID != mod.ProjectID {
			writeError(w, http.StatusBadRequest, "module does not belong to the specified project")
			return
		}
		moduleUUID = mod.ID
		module = mod
	}
	var workItemID pgtype.UUID
	var workItemNode db.ResolveCockpitNodeForTodoByIDRow
	if hasWorkItem {
		node, resolved := h.resolveTodoCockpitNode(w, r, ctx, *req.LinkedWorkItemID, "linked_work_item_id")
		if !resolved {
			return
		}
		if hasProject && node.ResolvedProjectID.Valid && node.ResolvedProjectID != projectUUID {
			writeError(w, http.StatusBadRequest, "work item does not belong to the specified project")
			return
		}
		if hasModule && node.ResolvedModuleID.Valid && node.ResolvedModuleID != moduleUUID {
			writeError(w, http.StatusBadRequest, "work item does not belong to the specified module")
			return
		}
		workItemID = node.ID
		workItemNode = node
	}
	var cockpitNode db.ResolveCockpitNodeForTodoByIDRow
	if hasCockpitNode {
		node, resolved := h.resolveTodoCockpitNode(w, r, ctx, *req.LinkedCockpitNodeID, "linked_cockpit_node_id")
		if !resolved {
			return
		}
		if hasProject && node.ResolvedProjectID.Valid && node.ResolvedProjectID != projectUUID {
			writeError(w, http.StatusBadRequest, "cockpit category does not belong to the specified project")
			return
		}
		if hasModule && node.ResolvedModuleID.Valid && node.ResolvedModuleID != moduleUUID {
			writeError(w, http.StatusBadRequest, "cockpit category does not belong to the specified module")
			return
		}
		if hasWorkItem && node.ResolvedWorkItemID.Valid && node.ResolvedWorkItemID != workItemID {
			writeError(w, http.StatusBadRequest, "cockpit category does not belong to the specified work item")
			return
		}
		cockpitNode = node
	}

	// Derive the whole linked ownership tuple from the finest explicit target,
	// falling back to the linked issue's own scope. An explicit target always
	// wins over issue inheritance.
	var ownership resolvedTodoOwnership
	switch {
	case hasCockpitNode:
		ownership = h.ownershipFromCockpitNode(cockpitNode)
		if !ownership.projectID.Valid {
			ownership.projectID = projectUUID
		}
		if !ownership.moduleID.Valid {
			ownership.moduleID = moduleUUID
		}
		if !ownership.workItemID.Valid {
			ownership.workItemID = workItemID
		}
	case hasWorkItem:
		ownership = h.ownershipFromCockpitNode(workItemNode)
		ownership.workItemID = workItemID
		ownership.cockpitNodeID = workItemID
		if !ownership.projectID.Valid {
			ownership.projectID = projectUUID
		}
		if !ownership.moduleID.Valid {
			ownership.moduleID = moduleUUID
		}
	case hasModule:
		ownership = resolvedTodoOwnership{
			projectID:     module.ProjectID,
			moduleID:      module.ID,
			cockpitNodeID: h.resolveCockpitNodeForModule(r.Context(), ctx.wsUUID, module.ID),
		}
	case hasProject:
		ownership = resolvedTodoOwnership{
			projectID:     projectUUID,
			cockpitNodeID: h.resolveCockpitNodeForProject(r.Context(), ctx.wsUUID, projectUUID),
		}
	case linkedIssue != nil:
		ownership = h.ownershipFromIssue(r.Context(), ctx.wsUUID, *linkedIssue)
	}
	effectiveProject := effectiveTodoProject(linkedIssueProject, ownership.projectID)

	// Resolve assignees: defaults to the acting human; agents must name at least one.
	var assignees []pgtype.UUID
	switch {
	case req.AssigneeUserIDs != nil:
		assignees, ok = resolveTodoAssigneeList(w, ctx, *req.AssigneeUserIDs)
		if !ok {
			return
		}
		if req.AssigneeUserID != nil && strings.TrimSpace(*req.AssigneeUserID) != "" {
			single, ok := resolveSingleTodoAssignee(w, ctx, *req.AssigneeUserID, "assignee_user_id")
			if !ok {
				return
			}
			if single != assignees[0] {
				writeError(w, http.StatusBadRequest, "assignee_user_id conflicts with assignee_user_ids")
				return
			}
		}
	case req.AssigneeUserID != nil && strings.TrimSpace(*req.AssigneeUserID) != "":
		single, ok := resolveSingleTodoAssignee(w, ctx, *req.AssigneeUserID, "assignee_user_id")
		if !ok {
			return
		}
		assignees = []pgtype.UUID{single}
	default:
		if !ctx.isHuman() {
			writeError(w, http.StatusBadRequest, "assignee_user_id or assignee_user_ids is required for agents")
			return
		}
		assignees = []pgtype.UUID{ctx.viewerUUID}
	}

	isPrivateSelf := ctx.isHuman() && visibility == todoVisibilityPrivate && len(assignees) == 1 && assignees[0] == ctx.viewerUUID
	if visibility == todoVisibilityPrivate && !isPrivateSelf {
		writeError(w, http.StatusBadRequest, "a private todo can only be assigned to its creator")
		return
	}
	var status pgtype.Text
	if req.Status != nil {
		if *req.Status != todoStatusOpen && *req.Status != todoStatusDone {
			writeError(w, http.StatusBadRequest, "invalid status")
			return
		}
		status = strToText(*req.Status)
	}
	importDone := status.String == todoStatusDone
	silent := req.Silent != nil && *req.Silent
	if (importDone || silent) && !isPrivateSelf {
		writeError(w, http.StatusBadRequest, "done or silent creation requires a private todo assigned to yourself")
		return
	}
	var completedAt pgtype.Timestamptz
	if req.CompletedAt != nil {
		if !importDone {
			writeError(w, http.StatusBadRequest, "completed_at requires status done")
			return
		}
		completedAt, ok = parseTodoRemindAt(*req.CompletedAt)
		if !ok {
			writeError(w, http.StatusBadRequest, "completed_at must be an RFC3339 timestamp")
			return
		}
	} else if importDone {
		completedAt = pgtype.Timestamptz{Time: time.Now().UTC(), Valid: true}
	}
	for _, assigneeID := range assignees {
		if _, found := h.todoAssignee(r.Context(), ctx.wsUUID, uuidToString(assigneeID)); !found {
			writeError(w, http.StatusBadRequest, "assignee_user_id does not refer to a non-guest member of this workspace")
			return
		}
		if allowed, err := h.todoAssigneeCanSeeProject(r.Context(), ctx.wsUUID, assigneeID, effectiveProject); err != nil {
			writeError(w, http.StatusInternalServerError, "failed to resolve project access")
			return
		} else if !allowed {
			writeError(w, http.StatusBadRequest, "assignee cannot access the todo's project")
			return
		}
	}

	if req.IdempotencyKey != nil {
		key := strings.TrimSpace(*req.IdempotencyKey)
		req.IdempotencyKey = nil
		if key != "" {
			req.IdempotencyKey = &key
		}
	}
	if req.IdempotencyKey != nil {
		existing, err := h.Queries.GetTodoItemByIdempotencyKey(r.Context(), db.GetTodoItemByIdempotencyKeyParams{
			WorkspaceID: ctx.wsUUID, IdempotencyKey: strToText(*req.IdempotencyKey),
		})
		if err == nil {
			if !todoVisibleTo(existing, ctx.actorType, ctx.actorID) {
				writeError(w, http.StatusNotFound, "todo not found")
				return
			}
			loaded, ok := h.loadTodoRow(w, r, ctx, uuidToString(existing.ID))
			if !ok {
				return
			}
			h.respondTodo(w, r, ctx, loaded, http.StatusOK, "")
			return
		}
		if !errors.Is(err, pgx.ErrNoRows) {
			writeError(w, http.StatusInternalServerError, "failed to check idempotency key")
			return
		}
		if strings.HasPrefix(*req.IdempotencyKey, todoRecurrenceKeyPrefix) {
			writeError(w, http.StatusBadRequest, "idempotency_key uses a reserved prefix")
			return
		}
	}

	maxPos, err := h.Queries.GetMaxTodoItemPosition(r.Context(), ctx.wsUUID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to position todo")
		return
	}

	var notes string
	if req.Notes != nil {
		notes = sanitizeNullBytes(*req.Notes)
	}
	var sourceCommentID, meetingID pgtype.UUID
	if req.SourceCommentID != nil && *req.SourceCommentID != "" {
		sourceCommentID, ok = parseUUIDOrBadRequest(w, *req.SourceCommentID, "source_comment_id")
		if !ok {
			return
		}
	}
	if req.LinkedMeetingID != nil && *req.LinkedMeetingID != "" {
		meetingID, ok = parseUUIDOrBadRequest(w, *req.LinkedMeetingID, "linked_meeting_id")
		if !ok {
			return
		}
	}

	params := db.CreateTodoItemParams{
		ID:                  dbid.NewV7(),
		WorkspaceID:         ctx.wsUUID,
		Title:               title,
		Notes:               notes,
		Status:              status,
		DueTime:             details.dueTime,
		RemindAt:            details.remindAt,
		Recurrence:          details.recurrence,
		Subtasks:            details.subtasks,
		Tags:                details.tags,
		CompletedAt:         completedAt,
		Priority:            strToText(priority),
		DueDate:             dueDate,
		Position:            maxPos + 1000,
		Visibility:          strToText(visibility),
		AssigneeUserID:      assignees[0],
		CreatorType:         ctx.actorType,
		CreatorID:           parseUUID(ctx.actorID),
		SourceType:          strToText(sourceType),
		ProjectID:           ownership.projectID,
		ModuleID:            ownership.moduleID,
		SourceCommentID:     sourceCommentID,
		LinkedMeetingID:     meetingID,
		LinkedWorkItemID:    ownership.workItemID,
		LinkedCockpitNodeID: ownership.cockpitNodeID,
	}
	if importDone {
		params.CompletedByType = strToText(ctx.actorType)
		params.CompletedByID = ctx.viewerUUID
	}
	if linkedIssue != nil {
		params.LinkedIssueID = linkedIssue.ID
	}
	if !ctx.isHuman() {
		if taskUUID, err := util.ParseUUID(r.Header.Get("X-Task-ID")); err == nil {
			params.SourceTaskID = taskUUID
		}
	}
	if req.IdempotencyKey != nil {
		params.IdempotencyKey = strToText(*req.IdempotencyKey)
	}

	tx, err := h.TxStarter.Begin(r.Context())
	if err != nil {
		slog.Warn("create todo begin tx failed", append(logger.RequestAttrs(r), "error", err)...)
		writeError(w, http.StatusInternalServerError, "failed to create todo")
		return
	}
	defer tx.Rollback(r.Context())
	qtx := h.Queries.WithTx(tx)

	params.Number, err = qtx.NextTodoNumber(r.Context(), ctx.wsUUID)
	if err != nil {
		slog.Warn("todo number allocation failed", append(logger.RequestAttrs(r), "error", err)...)
		writeError(w, http.StatusInternalServerError, "failed to create todo")
		return
	}
	item, err := qtx.CreateTodoItem(r.Context(), params)
	if err != nil {
		_ = tx.Rollback(r.Context())
		// A concurrent retry with the same idempotency key loses the unique
		// index race; return the row the winner wrote.
		if req.IdempotencyKey != nil && isUniqueViolation(err) {
			existing, getErr := h.Queries.GetTodoItemByIdempotencyKey(r.Context(), db.GetTodoItemByIdempotencyKeyParams{
				WorkspaceID: ctx.wsUUID, IdempotencyKey: strToText(*req.IdempotencyKey),
			})
			if getErr == nil {
				loaded, ok := h.loadTodoRow(w, r, ctx, uuidToString(existing.ID))
				if !ok {
					return
				}
				h.respondTodo(w, r, ctx, loaded, http.StatusOK, "")
				return
			}
		}
		slog.Warn("create todo failed", append(logger.RequestAttrs(r), "error", err)...)
		writeError(w, http.StatusInternalServerError, "failed to create todo")
		return
	}
	for idx, assigneeID := range assignees {
		if err := qtx.SeedTodoItemAssignee(r.Context(), db.SeedTodoItemAssigneeParams{
			TodoID:          item.ID,
			WorkspaceID:     item.WorkspaceID,
			UserID:          assigneeID,
			Position:        int32(idx),
			CompletedAt:     item.CompletedAt,
			CompletedByType: item.CompletedByType,
			CompletedByID:   item.CompletedByID,
		}); err != nil {
			slog.Warn("create todo assignees failed", append(logger.RequestAttrs(r), "error", err)...)
			writeError(w, http.StatusInternalServerError, "failed to create todo")
			return
		}
	}
	if err := tx.Commit(r.Context()); err != nil {
		slog.Warn("create todo commit failed", append(logger.RequestAttrs(r), "error", err)...)
		writeError(w, http.StatusInternalServerError, "failed to create todo")
		return
	}
	if !silent {
		for _, assigneeID := range assignees {
			h.deliverTodoAssigned(r.Context(), item, assigneeID, ctx.actorType, ctx.actorID)
		}
	}
	h.respondTodo(w, r, ctx, item, http.StatusCreated, protocol.EventTodoCreated)
}

type updateTodoRequest struct {
	todoDetailsInput
	ClearDueTime             bool      `json:"clear_due_time"`
	ClearRemindAt            bool      `json:"clear_remind_at"`
	Title                    *string   `json:"title"`
	Notes                    *string   `json:"notes"`
	Priority                 *string   `json:"priority"`
	DueDate                  *string   `json:"due_date"`
	ClearDueDate             bool      `json:"clear_due_date"`
	AssigneeUserID           *string   `json:"assignee_user_id"`
	AssigneeUserIDs          *[]string `json:"assignee_user_ids"`
	Visibility               *string   `json:"visibility"`
	ProjectID                *string   `json:"project_id"`
	ClearProjectID           bool      `json:"clear_project_id"`
	ModuleID                 *string   `json:"module_id"`
	ClearModuleID            bool      `json:"clear_module_id"`
	LinkedIssueID            *string   `json:"linked_issue_id"`
	ClearLinkedIssueID       bool      `json:"clear_linked_issue_id"`
	LinkedWorkItemID         *string   `json:"linked_work_item_id"`
	ClearLinkedWorkItemID    bool      `json:"clear_linked_work_item_id"`
	LinkedCockpitNodeID      *string   `json:"linked_cockpit_node_id"`
	ClearLinkedCockpitNodeID bool      `json:"clear_linked_cockpit_node_id"`
	Position                 *float64  `json:"position"`
	ExpectedRevision         *int64    `json:"expected_revision"`
}

func (h *Handler) GetTodo(w http.ResponseWriter, r *http.Request) {
	ctx, ok := h.loadTodoRequestContext(w, r)
	if !ok {
		return
	}
	item, ok := h.loadTodoRow(w, r, ctx, chi.URLParam(r, "id"))
	if !ok {
		return
	}
	h.respondTodo(w, r, ctx, item, http.StatusOK, "")
}

func (h *Handler) UpdateTodo(w http.ResponseWriter, r *http.Request) {
	ctx, ok := h.loadTodoRequestContext(w, r)
	if !ok {
		return
	}
	item, ok := h.loadTodoRow(w, r, ctx, chi.URLParam(r, "id"))
	if !ok {
		return
	}
	currentAssignees, err := h.loadTodoAssignees(r.Context(), item)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to load todo assignees")
		return
	}
	if !todoEditableBy(item, currentAssignees, ctx.actorType, ctx.actorID, ctx.member) {
		writeError(w, http.StatusForbidden, "you cannot edit this todo")
		return
	}
	var req updateTodoRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}

	if req.DueTime != nil && req.ClearDueTime {
		writeError(w, http.StatusBadRequest, "due_time conflicts with clear_due_time")
		return
	}
	if req.RemindAt != nil && req.ClearRemindAt {
		writeError(w, http.StatusBadRequest, "remind_at conflicts with clear_remind_at")
		return
	}
	details, message := req.todoDetailsInput.parse()
	if message != "" {
		writeError(w, http.StatusBadRequest, message)
		return
	}

	params := db.UpdateTodoItemParams{
		DueTime: details.dueTime, ClearDueTime: req.ClearDueTime,
		RemindAt: details.remindAt, ClearRemindAt: req.ClearRemindAt,
		Recurrence: details.recurrence, Subtasks: details.subtasks, Tags: details.tags,
		ID: item.ID, WorkspaceID: item.WorkspaceID,
		ClearDueDate: req.ClearDueDate, ClearProjectID: req.ClearProjectID,
		ClearModuleID: req.ClearModuleID, ClearLinkedIssueID: req.ClearLinkedIssueID,
		ClearLinkedWorkItemID:    req.ClearLinkedWorkItemID,
		ClearLinkedCockpitNodeID: req.ClearLinkedCockpitNodeID,
	}
	if req.ExpectedRevision != nil {
		params.ExpectedRevision = pgtype.Int8{Int64: *req.ExpectedRevision, Valid: true}
	}
	if req.Title != nil {
		title := strings.TrimSpace(sanitizeNullBytes(*req.Title))
		if title == "" {
			writeError(w, http.StatusBadRequest, "title cannot be empty")
			return
		}
		if utf8.RuneCountInString(title) > todoMaxTitleLen {
			writeError(w, http.StatusBadRequest, fmt.Sprintf("title must be %d characters or fewer", todoMaxTitleLen))
			return
		}
		params.Title = strToText(title)
	}
	if req.Notes != nil {
		params.Notes = strToText(sanitizeNullBytes(*req.Notes))
	}
	if req.Priority != nil {
		if !todoPriorities[*req.Priority] {
			writeError(w, http.StatusBadRequest, "invalid priority")
			return
		}
		params.Priority = strToText(*req.Priority)
	}
	if req.DueDate != nil && !req.ClearDueDate {
		t, err := time.Parse("2006-01-02", *req.DueDate)
		if err != nil {
			writeError(w, http.StatusBadRequest, "due_date must be YYYY-MM-DD")
			return
		}
		params.DueDate = pgtype.Date{Time: t, Valid: true}
	}
	if req.Position != nil {
		params.Position = pgtype.Float8{Float64: *req.Position, Valid: true}
	}

	// Effective visibility/assignees after this patch, used for the privacy and
	// project-access checks.
	nextVisibility := item.Visibility
	if req.Visibility != nil {
		switch *req.Visibility {
		case todoVisibilityWorkspace, todoVisibilityPrivate:
			nextVisibility = *req.Visibility
		default:
			writeError(w, http.StatusBadRequest, "invalid visibility")
			return
		}
	}
	hasAssigneeChange := req.AssigneeUserIDs != nil || req.AssigneeUserID != nil
	var nextAssignees []pgtype.UUID
	switch {
	case req.AssigneeUserIDs != nil:
		nextAssignees, ok = resolveTodoAssigneeList(w, ctx, *req.AssigneeUserIDs)
		if !ok {
			return
		}
		if req.AssigneeUserID != nil && strings.TrimSpace(*req.AssigneeUserID) != "" {
			single, ok := resolveSingleTodoAssignee(w, ctx, *req.AssigneeUserID, "assignee_user_id")
			if !ok {
				return
			}
			if single != nextAssignees[0] {
				writeError(w, http.StatusBadRequest, "assignee_user_id conflicts with assignee_user_ids")
				return
			}
		}
	case req.AssigneeUserID != nil:
		single, ok := resolveSingleTodoAssignee(w, ctx, *req.AssigneeUserID, "assignee_user_id")
		if !ok {
			return
		}
		nextAssignees = []pgtype.UUID{single}
	default:
		nextAssignees = make([]pgtype.UUID, 0, len(currentAssignees))
		for _, a := range currentAssignees {
			nextAssignees = append(nextAssignees, a.UserID)
		}
		if len(nextAssignees) == 0 && item.AssigneeUserID.Valid {
			nextAssignees = []pgtype.UUID{item.AssigneeUserID}
		}
	}
	if item.Visibility == todoVisibilityPrivate && req.Visibility == nil && hasAssigneeChange &&
		(len(nextAssignees) != 1 || nextAssignees[0] != ctx.viewerUUID) {
		nextVisibility = todoVisibilityWorkspace
	}
	if nextVisibility == todoVisibilityPrivate {
		if !ctx.isHuman() {
			writeError(w, http.StatusBadRequest, "agents cannot create private todos")
			return
		}
		if item.CreatorType != "member" || len(nextAssignees) != 1 || uuidToString(item.CreatorID) != uuidToString(nextAssignees[0]) {
			writeError(w, http.StatusBadRequest, "a private todo can only be assigned to its creator")
			return
		}
	}

	nextIssue := item.LinkedIssueID
	if req.ClearLinkedIssueID {
		nextIssue = pgtype.UUID{}
	} else if req.LinkedIssueID != nil {
		issue, ok := h.loadIssueForUser(w, r, *req.LinkedIssueID)
		if !ok {
			return
		}
		nextIssue = issue.ID
	}

	hasOwnershipChange := req.ProjectID != nil || req.ClearProjectID ||
		req.ModuleID != nil || req.ClearModuleID ||
		req.LinkedWorkItemID != nil || req.ClearLinkedWorkItemID ||
		req.LinkedCockpitNodeID != nil || req.ClearLinkedCockpitNodeID

	next := resolvedTodoOwnership{
		projectID:     item.ProjectID,
		moduleID:      item.ModuleID,
		workItemID:    item.LinkedWorkItemID,
		cockpitNodeID: item.LinkedCockpitNodeID,
	}

	if hasOwnershipChange {
		newProject := req.ProjectID != nil && !req.ClearProjectID
		newModule := req.ModuleID != nil && !req.ClearModuleID
		newWorkItem := req.LinkedWorkItemID != nil && !req.ClearLinkedWorkItemID
		newCockpitNode := req.LinkedCockpitNodeID != nil && !req.ClearLinkedCockpitNodeID

		var projectUUID pgtype.UUID
		if newProject {
			projectUUID, ok = parseUUIDOrBadRequest(w, *req.ProjectID, "project_id")
			if !ok {
				return
			}
			if !h.requireProjectVisible(w, r, ctx.workspaceID, projectUUID, http.StatusNotFound, "project not found") {
				return
			}
		}
		var module db.Module
		if newModule {
			mod, resolved := h.resolveTodoModule(w, r, ctx, *req.ModuleID)
			if !resolved {
				return
			}
			if newProject && projectUUID != mod.ProjectID {
				writeError(w, http.StatusBadRequest, "module does not belong to the specified project")
				return
			}
			module = mod
		}
		var workItemNode db.ResolveCockpitNodeForTodoByIDRow
		if newWorkItem {
			node, resolved := h.resolveTodoCockpitNode(w, r, ctx, *req.LinkedWorkItemID, "linked_work_item_id")
			if !resolved {
				return
			}
			if newProject && node.ResolvedProjectID.Valid && node.ResolvedProjectID != projectUUID {
				writeError(w, http.StatusBadRequest, "work item does not belong to the specified project")
				return
			}
			if newModule && node.ResolvedModuleID.Valid && node.ResolvedModuleID != module.ID {
				writeError(w, http.StatusBadRequest, "work item does not belong to the specified module")
				return
			}
			workItemNode = node
		}
		var cockpitNode db.ResolveCockpitNodeForTodoByIDRow
		if newCockpitNode {
			node, resolved := h.resolveTodoCockpitNode(w, r, ctx, *req.LinkedCockpitNodeID, "linked_cockpit_node_id")
			if !resolved {
				return
			}
			if newProject && node.ResolvedProjectID.Valid && node.ResolvedProjectID != projectUUID {
				writeError(w, http.StatusBadRequest, "cockpit category does not belong to the specified project")
				return
			}
			if newModule && node.ResolvedModuleID.Valid && node.ResolvedModuleID != module.ID {
				writeError(w, http.StatusBadRequest, "cockpit category does not belong to the specified module")
				return
			}
			if newWorkItem && node.ResolvedWorkItemID.Valid && node.ResolvedWorkItemID != workItemNode.ID {
				writeError(w, http.StatusBadRequest, "cockpit category does not belong to the specified work item")
				return
			}
			cockpitNode = node
		}

		switch {
		case newCockpitNode:
			// Selecting any cockpit node replaces the whole tuple, so switching
			// from L4 to L1 clears stale module/work-item links.
			next = h.ownershipFromCockpitNode(cockpitNode)
			if !next.projectID.Valid {
				next.projectID = projectUUID
			}
			if !next.moduleID.Valid && newModule {
				next.moduleID = module.ID
			}
			if !next.workItemID.Valid && newWorkItem {
				next.workItemID = workItemNode.ID
			}
		case newWorkItem:
			next = h.ownershipFromCockpitNode(workItemNode)
			next.workItemID = workItemNode.ID
			next.cockpitNodeID = workItemNode.ID
			if !next.projectID.Valid {
				next.projectID = projectUUID
			}
			if !next.moduleID.Valid && newModule {
				next.moduleID = module.ID
			}
		case newModule:
			next = resolvedTodoOwnership{
				projectID:     module.ProjectID,
				moduleID:      module.ID,
				cockpitNodeID: h.resolveCockpitNodeForModule(r.Context(), ctx.wsUUID, module.ID),
			}
		case newProject:
			next = resolvedTodoOwnership{
				projectID:     projectUUID,
				cockpitNodeID: h.resolveCockpitNodeForProject(r.Context(), ctx.wsUUID, projectUUID),
			}
		case req.ClearLinkedCockpitNodeID || req.ClearProjectID:
			next = resolvedTodoOwnership{}
		case req.ClearModuleID:
			next.moduleID = pgtype.UUID{}
			next.workItemID = pgtype.UUID{}
			if next.projectID.Valid {
				next.cockpitNodeID = h.resolveCockpitNodeForProject(r.Context(), ctx.wsUUID, next.projectID)
			} else {
				next.cockpitNodeID = pgtype.UUID{}
			}
		case req.ClearLinkedWorkItemID:
			next.workItemID = pgtype.UUID{}
			if next.moduleID.Valid {
				next.cockpitNodeID = h.resolveCockpitNodeForModule(r.Context(), ctx.wsUUID, next.moduleID)
			} else if next.projectID.Valid {
				next.cockpitNodeID = h.resolveCockpitNodeForProject(r.Context(), ctx.wsUUID, next.projectID)
			} else {
				next.cockpitNodeID = pgtype.UUID{}
			}
		}
	} else if req.LinkedIssueID != nil && !req.ClearLinkedIssueID &&
		!item.ProjectID.Valid && !item.ModuleID.Valid &&
		!item.LinkedWorkItemID.Valid && !item.LinkedCockpitNodeID.Valid {
		// Linking an issue onto an unowned todo inherits the issue's full scope.
		if issue, err := h.Queries.GetIssue(r.Context(), nextIssue); err == nil {
			next = h.ownershipFromIssue(r.Context(), ctx.wsUUID, issue)
		}
	}

	if hasOwnershipChange ||
		next.projectID != item.ProjectID || next.moduleID != item.ModuleID ||
		next.workItemID != item.LinkedWorkItemID || next.cockpitNodeID != item.LinkedCockpitNodeID {
		params.ProjectID = next.projectID
		params.ClearProjectID = !next.projectID.Valid
		params.ModuleID = next.moduleID
		params.ClearModuleID = !next.moduleID.Valid
		params.LinkedWorkItemID = next.workItemID
		params.ClearLinkedWorkItemID = !next.workItemID.Valid
		params.LinkedCockpitNodeID = next.cockpitNodeID
		params.ClearLinkedCockpitNodeID = !next.cockpitNodeID.Valid
	}

	var issueProject pgtype.UUID
	if nextIssue.Valid {
		if issue, err := h.Queries.GetIssue(r.Context(), nextIssue); err == nil {
			issueProject = issue.ProjectID
		}
	}
	effectiveProject := effectiveTodoProject(issueProject, h.ownershipProject(r.Context(), ctx.wsUUID, next))
	if hasAssigneeChange || req.ProjectID != nil || req.ClearProjectID ||
		req.ModuleID != nil || req.ClearModuleID ||
		req.LinkedIssueID != nil || req.ClearLinkedIssueID ||
		req.LinkedWorkItemID != nil || req.ClearLinkedWorkItemID ||
		req.LinkedCockpitNodeID != nil || req.ClearLinkedCockpitNodeID {
		for _, assigneeID := range nextAssignees {
			if _, found := h.todoAssignee(r.Context(), ctx.wsUUID, uuidToString(assigneeID)); !found {
				writeError(w, http.StatusBadRequest, "assignee_user_id does not refer to a non-guest member of this workspace")
				return
			}
			if allowed, err := h.todoAssigneeCanSeeProject(r.Context(), ctx.wsUUID, assigneeID, effectiveProject); err != nil {
				writeError(w, http.StatusInternalServerError, "failed to resolve project access")
				return
			} else if !allowed {
				writeError(w, http.StatusBadRequest, "assignee cannot access the todo's project")
				return
			}
		}
	}
	if hasAssigneeChange {
		params.AssigneeUserID = nextAssignees[0]
	}
	if req.Visibility != nil || nextVisibility != item.Visibility {
		params.Visibility = strToText(nextVisibility)
	}
	if req.LinkedIssueID != nil && !params.ClearLinkedIssueID {
		params.LinkedIssueID = nextIssue
	}

	tx, err := h.TxStarter.Begin(r.Context())
	if err != nil {
		slog.Warn("update todo begin tx failed", append(logger.RequestAttrs(r), "error", err)...)
		writeError(w, http.StatusInternalServerError, "failed to update todo")
		return
	}
	defer tx.Rollback(r.Context())
	qtx := h.Queries.WithTx(tx)

	if hasAssigneeChange || req.Visibility != nil {
		locked, lockErr := qtx.LockTodoItemForUpdate(r.Context(), db.LockTodoItemForUpdateParams{
			ID: item.ID, WorkspaceID: item.WorkspaceID,
		})
		if lockErr != nil {
			if errors.Is(lockErr, pgx.ErrNoRows) {
				writeError(w, http.StatusNotFound, "todo not found")
				return
			}
			slog.Warn("update todo lock failed", append(logger.RequestAttrs(r), "error", lockErr)...)
			writeError(w, http.StatusInternalServerError, "failed to update todo")
			return
		}
		if !todoVisibleTo(locked, ctx.actorType, ctx.actorID) {
			writeError(w, http.StatusNotFound, "todo not found")
			return
		}
		// Visibility and assignees were validated together against this revision.
		if locked.Revision != item.Revision {
			writeError(w, http.StatusConflict, "todo revision changed")
			return
		}
		if hasAssigneeChange {
			if _, err := seedLegacyTodoAssigneeIfMissing(r.Context(), qtx, locked); err != nil {
				slog.Warn("update todo seed legacy assignee failed", append(logger.RequestAttrs(r), "error", err)...)
				writeError(w, http.StatusInternalServerError, "failed to update todo")
				return
			}
		}
	}

	updated, err := qtx.UpdateTodoItem(r.Context(), params)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			if req.ExpectedRevision != nil {
				writeError(w, http.StatusConflict, "todo revision changed")
			} else {
				writeError(w, http.StatusNotFound, "todo not found")
			}
			return
		}
		slog.Warn("update todo failed", append(logger.RequestAttrs(r), "error", err)...)
		writeError(w, http.StatusInternalServerError, "failed to update todo")
		return
	}
	if hasAssigneeChange {
		for idx, assigneeID := range nextAssignees {
			if _, err := qtx.UpsertTodoItemAssignee(r.Context(), db.UpsertTodoItemAssigneeParams{
				TodoID:      updated.ID,
				WorkspaceID: updated.WorkspaceID,
				UserID:      assigneeID,
				Position:    int32(idx),
			}); err != nil {
				slog.Warn("update todo upsert assignee failed", append(logger.RequestAttrs(r), "error", err)...)
				writeError(w, http.StatusInternalServerError, "failed to update todo")
				return
			}
		}
		if err := qtx.DeleteRemovedTodoItemAssignees(r.Context(), db.DeleteRemovedTodoItemAssigneesParams{
			WorkspaceID: updated.WorkspaceID,
			TodoID:      updated.ID,
			KeepUserIds: nextAssignees,
		}); err != nil {
			slog.Warn("update todo delete removed assignees failed", append(logger.RequestAttrs(r), "error", err)...)
			writeError(w, http.StatusInternalServerError, "failed to update todo")
			return
		}
		if updated.Status != todoStatusCancelled {
			afterAssignees, err := qtx.ListTodoItemAssignees(r.Context(), db.ListTodoItemAssigneesParams{
				WorkspaceID: updated.WorkspaceID,
				TodoID:      updated.ID,
			})
			if err != nil {
				slog.Warn("update todo reload assignees failed", append(logger.RequestAttrs(r), "error", err)...)
				writeError(w, http.StatusInternalServerError, "failed to update todo")
				return
			}
			if todoAllAssigneesDone(afterAssignees) {
				if updated.Status != todoStatusDone {
					if !ctx.isHuman() {
						writeError(w, http.StatusForbidden, "agents cannot complete human todos by removing incomplete assignees")
						return
					}
					updated, err = qtx.CompleteTodoItem(r.Context(), db.CompleteTodoItemParams{
						CompletedByType: ctx.actorType,
						CompletedByID:   parseUUID(ctx.actorID),
						ID:              updated.ID,
						WorkspaceID:     updated.WorkspaceID,
					})
					if err != nil {
						slog.Warn("update todo auto-complete failed", append(logger.RequestAttrs(r), "error", err)...)
						writeError(w, http.StatusInternalServerError, "failed to update todo")
						return
					}
				}
			} else if updated.Status == todoStatusDone {
				updated, err = qtx.ReopenTodoItem(r.Context(), db.ReopenTodoItemParams{
					ID:          updated.ID,
					WorkspaceID: updated.WorkspaceID,
				})
				if err != nil {
					slog.Warn("update todo auto-reopen failed", append(logger.RequestAttrs(r), "error", err)...)
					writeError(w, http.StatusInternalServerError, "failed to update todo")
					return
				}
			}
		}
	}
	if err := tx.Commit(r.Context()); err != nil {
		slog.Warn("update todo commit failed", append(logger.RequestAttrs(r), "error", err)...)
		writeError(w, http.StatusInternalServerError, "failed to update todo")
		return
	}

	if hasAssigneeChange {
		oldSet := make(map[[16]byte]bool, len(currentAssignees))
		for _, a := range currentAssignees {
			oldSet[a.UserID.Bytes] = true
		}
		for _, assigneeID := range nextAssignees {
			if !oldSet[assigneeID.Bytes] {
				h.deliverTodoAssigned(r.Context(), updated, assigneeID, ctx.actorType, ctx.actorID)
			}
		}
	}
	if item.Status != todoStatusDone && updated.Status == todoStatusDone {
		h.deliverTodoCompleted(r.Context(), updated, ctx.actorType, ctx.actorID)
	}
	// If a previously workspace-visible todo became private, emit a content-free
	// removal to workspace subscribers so other members drop it immediately.
	if item.Visibility == todoVisibilityWorkspace && updated.Visibility == todoVisibilityPrivate {
		h.Bus.Publish(events.Event{
			Type:        protocol.EventTodoDeleted,
			WorkspaceID: ctx.workspaceID,
			ActorType:   ctx.actorType,
			ActorID:     ctx.actorID,
			Payload: map[string]any{
				"todo_id":         uuidToString(item.ID),
				"project_id":      uuidToPtr(effectiveProject),
				"linked_issue_id": uuidToPtr(item.LinkedIssueID),
			},
		})
	}
	h.respondTodo(w, r, ctx, updated, http.StatusOK, protocol.EventTodoUpdated)
}

type todoCompletionRequest struct {
	AssigneeUserID *string `json:"assignee_user_id"`
	All            bool    `json:"all"`
}

func (h *Handler) resolveTodoCompletionTarget(
	w http.ResponseWriter,
	r *http.Request,
	ctx todoRequestContext,
	item db.TodoItem,
	assignees []db.TodoItemAssignee,
	action string,
) (applyAll bool, targetUUID pgtype.UUID, ok bool) {
	var req todoCompletionRequest
	if r.Body != nil {
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil && !errors.Is(err, io.EOF) {
			writeError(w, http.StatusBadRequest, "invalid request body")
			return false, pgtype.UUID{}, false
		}
	}
	if !ctx.isHuman() {
		writeError(w, http.StatusForbidden, "agents cannot complete or reopen human todos")
		return false, pgtype.UUID{}, false
	}
	if !todoCompletableBy(item, assignees, ctx.actorType, ctx.actorID, ctx.member) {
		writeError(w, http.StatusForbidden, "you cannot "+action+" this todo")
		return false, pgtype.UUID{}, false
	}
	hasTarget := req.AssigneeUserID != nil && strings.TrimSpace(*req.AssigneeUserID) != ""
	if hasTarget && req.All {
		writeError(w, http.StatusBadRequest, "cannot specify both assignee_user_id and all")
		return false, pgtype.UUID{}, false
	}
	if hasTarget {
		targetUUID, ok = resolveSingleTodoAssignee(w, ctx, *req.AssigneeUserID, "assignee_user_id")
		if !ok {
			return false, pgtype.UUID{}, false
		}
		if !todoHasAssignee(assignees, uuidToString(targetUUID)) {
			writeError(w, http.StatusBadRequest, "assignee_user_id is not assigned to this todo")
			return false, pgtype.UUID{}, false
		}
		if uuidToString(targetUUID) != ctx.actorID && !todoIsCreatorOrAdmin(item, ctx.actorType, ctx.actorID, ctx.member) {
			writeError(w, http.StatusForbidden, "only the assignee, creator, or workspace admin can change another member's completion")
			return false, pgtype.UUID{}, false
		}
		return false, targetUUID, true
	}
	if req.All {
		if !todoIsCreatorOrAdmin(item, ctx.actorType, ctx.actorID, ctx.member) &&
			!(len(assignees) == 1 && todoHasAssignee(assignees, ctx.actorID)) {
			writeError(w, http.StatusForbidden, "only the creator or a workspace admin can update all assignees")
			return false, pgtype.UUID{}, false
		}
		return true, pgtype.UUID{}, true
	}
	if todoHasAssignee(assignees, ctx.actorID) {
		return false, ctx.viewerUUID, true
	}
	return true, pgtype.UUID{}, true
}

func (h *Handler) CompleteTodo(w http.ResponseWriter, r *http.Request) {
	ctx, ok := h.loadTodoRequestContext(w, r)
	if !ok {
		return
	}
	item, ok := h.loadTodoRow(w, r, ctx, chi.URLParam(r, "id"))
	if !ok {
		return
	}
	tx, err := h.TxStarter.Begin(r.Context())
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to complete todo")
		return
	}
	defer tx.Rollback(r.Context())
	qtx := h.Queries.WithTx(tx)

	lockedItem, err := qtx.LockTodoItemForUpdate(r.Context(), db.LockTodoItemForUpdateParams{
		ID:          item.ID,
		WorkspaceID: item.WorkspaceID,
	})
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			writeError(w, http.StatusNotFound, "todo not found")
			return
		}
		writeError(w, http.StatusInternalServerError, "failed to complete todo")
		return
	}
	if !todoVisibleTo(lockedItem, ctx.actorType, ctx.actorID) {
		writeError(w, http.StatusNotFound, "todo not found")
		return
	}
	if lockedItem.ProjectID != item.ProjectID || lockedItem.ModuleID != item.ModuleID ||
		lockedItem.LinkedIssueID != item.LinkedIssueID || lockedItem.LinkedWorkItemID != item.LinkedWorkItemID ||
		lockedItem.LinkedCockpitNodeID != item.LinkedCockpitNodeID {
		writeError(w, http.StatusConflict, "todo ownership changed")
		return
	}
	assignees, err := seedLegacyTodoAssigneeIfMissing(r.Context(), qtx, lockedItem)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to complete todo")
		return
	}
	applyAll, targetUUID, ok := h.resolveTodoCompletionTarget(w, r, ctx, lockedItem, assignees, "complete")
	if !ok {
		return
	}
	var rowsAffected int64
	if applyAll {
		rowsAffected, err = qtx.CompleteAllTodoItemAssignees(r.Context(), db.CompleteAllTodoItemAssigneesParams{
			CompletedByType: ctx.actorType,
			CompletedByID:   parseUUID(ctx.actorID),
			WorkspaceID:     lockedItem.WorkspaceID,
			TodoID:          lockedItem.ID,
		})
	} else {
		rowsAffected, err = qtx.CompleteTodoItemAssignee(r.Context(), db.CompleteTodoItemAssigneeParams{
			CompletedByType: ctx.actorType,
			CompletedByID:   parseUUID(ctx.actorID),
			WorkspaceID:     lockedItem.WorkspaceID,
			TodoID:          lockedItem.ID,
			UserID:          targetUUID,
		})
	}
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to complete todo")
		return
	}
	afterAssignees, err := qtx.ListTodoItemAssignees(r.Context(), db.ListTodoItemAssigneesParams{
		WorkspaceID: lockedItem.WorkspaceID,
		TodoID:      lockedItem.ID,
	})
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to complete todo")
		return
	}
	updated := lockedItem
	if todoAllAssigneesDone(afterAssignees) {
		if lockedItem.Status != todoStatusDone {
			updated, err = qtx.CompleteTodoItem(r.Context(), db.CompleteTodoItemParams{
				CompletedByType: ctx.actorType,
				CompletedByID:   parseUUID(ctx.actorID),
				ID:              lockedItem.ID,
				WorkspaceID:     lockedItem.WorkspaceID,
			})
			if err != nil {
				writeError(w, http.StatusInternalServerError, "failed to complete todo")
				return
			}
		} else if rowsAffected > 0 {
			updated, err = qtx.TouchTodoItemRevision(r.Context(), db.TouchTodoItemRevisionParams{
				ID:          lockedItem.ID,
				WorkspaceID: lockedItem.WorkspaceID,
			})
			if err != nil {
				writeError(w, http.StatusInternalServerError, "failed to complete todo")
				return
			}
		}
	} else if rowsAffected > 0 {
		updated, err = qtx.TouchTodoItemRevision(r.Context(), db.TouchTodoItemRevisionParams{
			ID:          lockedItem.ID,
			WorkspaceID: lockedItem.WorkspaceID,
		})
		if err != nil {
			writeError(w, http.StatusInternalServerError, "failed to complete todo")
			return
		}
	}
	becameDone := lockedItem.Status != todoStatusDone && updated.Status == todoStatusDone
	var nextResp *TodoItemResponse
	if becameDone && updated.Recurrence != "" && updated.Recurrence != "none" {
		next, err := createTodoRecurrence(r.Context(), qtx, updated, afterAssignees)
		if err != nil {
			slog.Warn("create recurring todo failed", append(logger.RequestAttrs(r), "error", err)...)
			writeError(w, http.StatusInternalServerError, "failed to create recurring todo")
			return
		}
		if next.ID.Valid {
			resp, err := loadTodoResponse(r.Context(), qtx, next, ctx.prefix)
			if err != nil {
				writeError(w, http.StatusInternalServerError, "failed to load recurring todo")
				return
			}
			nextResp = &resp
		}
	}
	resp, err := loadTodoResponse(r.Context(), qtx, updated, ctx.prefix)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to load todo")
		return
	}
	if err := tx.Commit(r.Context()); err != nil {
		writeError(w, http.StatusInternalServerError, "failed to complete todo")
		return
	}
	if becameDone {
		h.deliverTodoCompleted(r.Context(), updated, ctx.actorType, ctx.actorID)
	}
	h.publishTodoEvent(protocol.EventTodoUpdated, ctx, resp)
	if nextResp != nil {
		h.publishTodoEvent(protocol.EventTodoCreated, ctx, *nextResp)
		resp.NextTodo = nextResp
	}
	writeJSON(w, http.StatusOK, resp)
}

func (h *Handler) ReopenTodo(w http.ResponseWriter, r *http.Request) {
	ctx, ok := h.loadTodoRequestContext(w, r)
	if !ok {
		return
	}
	item, ok := h.loadTodoRow(w, r, ctx, chi.URLParam(r, "id"))
	if !ok {
		return
	}
	assignees, err := h.loadTodoAssignees(r.Context(), item)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to load todo assignees")
		return
	}
	applyAll, targetUUID, ok := h.resolveTodoCompletionTarget(w, r, ctx, item, assignees, "reopen")
	if !ok {
		return
	}

	tx, err := h.TxStarter.Begin(r.Context())
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to reopen todo")
		return
	}
	defer tx.Rollback(r.Context())
	qtx := h.Queries.WithTx(tx)

	lockedItem, err := qtx.LockTodoItemForUpdate(r.Context(), db.LockTodoItemForUpdateParams{
		ID:          item.ID,
		WorkspaceID: item.WorkspaceID,
	})
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			writeError(w, http.StatusNotFound, "todo not found")
			return
		}
		writeError(w, http.StatusInternalServerError, "failed to reopen todo")
		return
	}
	if _, err := seedLegacyTodoAssigneeIfMissing(r.Context(), qtx, lockedItem); err != nil {
		writeError(w, http.StatusInternalServerError, "failed to reopen todo")
		return
	}
	var rowsAffected int64
	if applyAll {
		rowsAffected, err = qtx.ReopenAllTodoItemAssignees(r.Context(), db.ReopenAllTodoItemAssigneesParams{
			WorkspaceID: lockedItem.WorkspaceID,
			TodoID:      lockedItem.ID,
		})
	} else {
		rowsAffected, err = qtx.ReopenTodoItemAssignee(r.Context(), db.ReopenTodoItemAssigneeParams{
			WorkspaceID: lockedItem.WorkspaceID,
			TodoID:      lockedItem.ID,
			UserID:      targetUUID,
		})
	}
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to reopen todo")
		return
	}
	afterAssignees, err := qtx.ListTodoItemAssignees(r.Context(), db.ListTodoItemAssigneesParams{
		WorkspaceID: lockedItem.WorkspaceID,
		TodoID:      lockedItem.ID,
	})
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to reopen todo")
		return
	}
	updated := lockedItem
	if !todoAllAssigneesDone(afterAssignees) {
		if lockedItem.Status != todoStatusOpen {
			updated, err = qtx.ReopenTodoItem(r.Context(), db.ReopenTodoItemParams{
				ID:          lockedItem.ID,
				WorkspaceID: lockedItem.WorkspaceID,
			})
			if err != nil {
				writeError(w, http.StatusInternalServerError, "failed to reopen todo")
				return
			}
		} else if rowsAffected > 0 {
			updated, err = qtx.TouchTodoItemRevision(r.Context(), db.TouchTodoItemRevisionParams{
				ID:          lockedItem.ID,
				WorkspaceID: lockedItem.WorkspaceID,
			})
			if err != nil {
				writeError(w, http.StatusInternalServerError, "failed to reopen todo")
				return
			}
		}
	}
	if err := tx.Commit(r.Context()); err != nil {
		writeError(w, http.StatusInternalServerError, "failed to reopen todo")
		return
	}
	h.respondTodo(w, r, ctx, updated, http.StatusOK, protocol.EventTodoUpdated)
}

type reorderTodosRequest struct {
	Items []struct {
		ID       string  `json:"id"`
		Position float64 `json:"position"`
	} `json:"items"`
}

func (h *Handler) ReorderTodos(w http.ResponseWriter, r *http.Request) {
	ctx, ok := h.loadTodoRequestContext(w, r)
	if !ok {
		return
	}
	var req reorderTodosRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	updatedCount := 0
	for _, entry := range req.Items {
		item, ok := h.loadTodoRow(w, r, ctx, entry.ID)
		if !ok {
			return
		}
		assignees, err := h.loadTodoAssignees(r.Context(), item)
		if err != nil {
			writeError(w, http.StatusInternalServerError, "failed to load todo assignees")
			return
		}
		if !todoEditableBy(item, assignees, ctx.actorType, ctx.actorID, ctx.member) {
			continue
		}
		updated, err := h.Queries.SetTodoItemPosition(r.Context(), db.SetTodoItemPositionParams{
			Position: entry.Position, ID: item.ID, WorkspaceID: ctx.wsUUID,
		})
		if err != nil {
			writeError(w, http.StatusInternalServerError, "failed to reorder todos")
			return
		}
		row, err := h.Queries.GetTodoItemByID(r.Context(), db.GetTodoItemByIDParams{ID: updated.ID, WorkspaceID: ctx.wsUUID})
		if err == nil {
			h.publishTodoEvent(protocol.EventTodoUpdated, ctx, todoResponseFromRecord(todoRecordFromGetRow(row), assignees, ctx.prefix))
		}
		updatedCount++
	}
	writeJSON(w, http.StatusOK, map[string]int{"updated": updatedCount})
}

type promoteTodoRequest struct {
	ProjectID    *string `json:"project_id"`
	ModuleID     *string `json:"module_id"`
	WorkItemID   *string `json:"work_item_id"`
	AssigneeType *string `json:"assignee_type"`
	AssigneeID   *string `json:"assignee_id"`
	Status       *string `json:"status"`
	Priority     *string `json:"priority"`
	MarkDone     bool    `json:"mark_done"`
}

func (h *Handler) PromoteTodo(w http.ResponseWriter, r *http.Request) {
	ctx, ok := h.loadTodoRequestContext(w, r)
	if !ok {
		return
	}
	if !ctx.isHuman() {
		writeError(w, http.StatusForbidden, "agents cannot promote todos to issues")
		return
	}
	item, ok := h.loadTodoRow(w, r, ctx, chi.URLParam(r, "id"))
	if !ok {
		return
	}
	assignees, err := h.loadTodoAssignees(r.Context(), item)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to load todo assignees")
		return
	}
	if !todoEditableBy(item, assignees, ctx.actorType, ctx.actorID, ctx.member) {
		writeError(w, http.StatusForbidden, "you cannot promote this todo")
		return
	}
	var req promoteTodoRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil && !errors.Is(err, io.EOF) {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}

	// Idempotent: a todo promoted earlier returns the issue it already created.
	if item.PromotedIssueID.Valid {
		existing, err := h.Queries.GetIssueInWorkspace(r.Context(), db.GetIssueInWorkspaceParams{
			ID: item.PromotedIssueID, WorkspaceID: ctx.wsUUID,
		})
		if err != nil {
			writeError(w, http.StatusInternalServerError, "failed to load promoted issue")
			return
		}
		row, err := h.Queries.GetTodoItemByID(r.Context(), db.GetTodoItemByIDParams{ID: item.ID, WorkspaceID: ctx.wsUUID})
		if err != nil {
			writeError(w, http.StatusInternalServerError, "failed to load todo")
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"todo":  todoResponseFromRecord(todoRecordFromGetRow(row), assignees, ctx.prefix),
			"issue": issueToResponse(existing, ctx.prefix),
		})
		return
	}

	var projectID, moduleID, workItemID, assigneeID pgtype.UUID
	sameProject := req.ProjectID == nil
	if req.ProjectID != nil && *req.ProjectID != "" {
		projectID, ok = parseUUIDOrBadRequest(w, *req.ProjectID, "project_id")
		if !ok {
			return
		}
		if !h.requireProjectVisible(w, r, ctx.workspaceID, projectID, http.StatusNotFound, "project not found") {
			return
		}
		sameProject = projectID == item.ProjectID
	} else if req.ProjectID == nil && item.ProjectID.Valid {
		projectID = item.ProjectID
	}
	if req.ModuleID != nil && *req.ModuleID != "" {
		moduleID, ok = parseUUIDOrBadRequest(w, *req.ModuleID, "module_id")
		if !ok {
			return
		}
	} else if req.ModuleID == nil && sameProject && item.ModuleID.Valid {
		moduleID = item.ModuleID
	}
	if req.WorkItemID != nil && *req.WorkItemID != "" {
		// Accept a UUID or a cockpit code, matching create/update/list. The
		// resolved node also fills the project/module the issue files into.
		node, resolved := h.resolveTodoCockpitNode(w, r, ctx, *req.WorkItemID, "work_item_id")
		if !resolved {
			return
		}
		workItemID = node.ID
		if req.ProjectID == nil && node.ResolvedProjectID.Valid {
			projectID = node.ResolvedProjectID
		}
		if req.ModuleID == nil && node.ResolvedModuleID.Valid &&
			(!projectID.Valid || projectID == node.ResolvedProjectID) {
			moduleID = node.ResolvedModuleID
		}
		if req.ProjectID != nil && node.ResolvedProjectID.Valid && projectID != node.ResolvedProjectID {
			writeError(w, http.StatusBadRequest, "work item does not belong to the specified project")
			return
		}
		if req.ModuleID != nil && node.ResolvedModuleID.Valid && moduleID != node.ResolvedModuleID {
			writeError(w, http.StatusBadRequest, "work item does not belong to the specified module")
			return
		}
	} else if req.WorkItemID == nil && sameProject && item.LinkedWorkItemID.Valid {
		workItemID = item.LinkedWorkItemID
	}
	var assigneeType pgtype.Text
	if req.AssigneeType != nil {
		assigneeType = strToText(*req.AssigneeType)
	}
	if req.AssigneeID != nil && *req.AssigneeID != "" {
		assigneeID, ok = parseUUIDOrBadRequest(w, *req.AssigneeID, "assignee_id")
		if !ok {
			return
		}
	}
	if status, msg := h.validateAssigneePair(r.Context(), r, ctx.workspaceID, assigneeType, assigneeID); status != 0 {
		writeError(w, status, msg)
		return
	}

	status := "todo"
	if req.Status != nil && *req.Status != "" {
		status = *req.Status
	}
	status, ok = h.resolveIssueStatusKey(w, r, ctx.wsUUID, status)
	if !ok {
		return
	}
	priority := item.Priority
	if priority == "" {
		priority = "none"
	}
	if req.Priority != nil && *req.Priority != "" {
		priority = *req.Priority
	}
	if !validateIssueEnum(w, "priority", priority, validIssuePriorities) {
		return
	}

	hidden, ok := h.requestHiddenProjects(w, r, ctx.workspaceID)
	if !ok {
		return
	}
	res, err := h.IssueService.Create(r.Context(), service.IssueCreateParams{
		WorkspaceID:  ctx.wsUUID,
		Title:        item.Title,
		Description:  strToText(item.Notes),
		Status:       status,
		Priority:     priority,
		AssigneeType: assigneeType,
		AssigneeID:   assigneeID,
		CreatorType:  "member",
		CreatorID:    parseUUID(ctx.actorID),
		ProjectID:    projectID,
		ModuleID:     moduleID,
		WorkItemID:   workItemID,
		DueDate:      item.DueDate,
	}, service.IssueCreateOpts{
		ActorID: ctx.actorID,
		BroadcastPayload: func(issue db.Issue, _ []db.Attachment, _ []db.IssueLabel) map[string]any {
			payload := issueToResponse(issue, ctx.prefix)
			h.fillStatusCategory(r.Context(), issue.WorkspaceID, hidden, &payload)
			return map[string]any{"issue": payload}
		},
	})
	if err != nil {
		slog.Warn("promote todo failed", append(logger.RequestAttrs(r), "error", err, "todo_id", uuidToString(item.ID))...)
		writeError(w, http.StatusBadRequest, "failed to create issue from todo")
		return
	}

	item, err = h.Queries.SetTodoItemPromotedIssue(r.Context(), db.SetTodoItemPromotedIssueParams{
		PromotedIssueID: res.Issue.ID, ID: item.ID, WorkspaceID: ctx.wsUUID,
	})
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to link promoted issue")
		return
	}
	if req.MarkDone && item.Status != todoStatusDone {
		tx, txErr := h.TxStarter.Begin(r.Context())
		if txErr == nil {
			qtx := h.Queries.WithTx(tx)
			locked, lockErr := qtx.LockTodoItemForUpdate(r.Context(), db.LockTodoItemForUpdateParams{
				ID: item.ID, WorkspaceID: ctx.wsUUID,
			})
			var completeErr error
			var updated db.TodoItem
			if lockErr != nil {
				completeErr = lockErr
			} else if _, seedErr := seedLegacyTodoAssigneeIfMissing(r.Context(), qtx, locked); seedErr != nil {
				completeErr = seedErr
			} else {
				_, completeErr = qtx.CompleteAllTodoItemAssignees(r.Context(), db.CompleteAllTodoItemAssigneesParams{
					CompletedByType: ctx.actorType,
					CompletedByID:   parseUUID(ctx.actorID),
					WorkspaceID:     ctx.wsUUID,
					TodoID:          locked.ID,
				})
			}
			if completeErr == nil {
				updated, completeErr = qtx.CompleteTodoItem(r.Context(), db.CompleteTodoItemParams{
					CompletedByType: ctx.actorType, CompletedByID: parseUUID(ctx.actorID),
					ID: item.ID, WorkspaceID: ctx.wsUUID,
				})
			}
			if completeErr == nil {
				if commitErr := tx.Commit(r.Context()); commitErr == nil {
					item = updated
					h.deliverTodoCompleted(r.Context(), updated, ctx.actorType, ctx.actorID)
				} else {
					_ = tx.Rollback(r.Context())
				}
			} else {
				_ = tx.Rollback(r.Context())
			}
		}
	}

	row, err := h.Queries.GetTodoItemByID(r.Context(), db.GetTodoItemByIDParams{ID: item.ID, WorkspaceID: ctx.wsUUID})
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to load todo")
		return
	}
	reloadedAssignees, err := h.Queries.ListTodoItemAssignees(r.Context(), db.ListTodoItemAssigneesParams{
		WorkspaceID: ctx.wsUUID,
		TodoID:      item.ID,
	})
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to load todo assignees")
		return
	}
	resp := todoResponseFromRecord(todoRecordFromGetRow(row), reloadedAssignees, ctx.prefix)
	h.publishTodoEvent(protocol.EventTodoUpdated, ctx, resp)
	issue := issueToResponse(res.Issue, ctx.prefix)
	h.fillStatusCategory(r.Context(), res.Issue.WorkspaceID, hidden, &issue)
	writeJSON(w, http.StatusOK, map[string]any{"todo": resp, "issue": issue})
}

func (h *Handler) DeleteTodo(w http.ResponseWriter, r *http.Request) {
	ctx, ok := h.loadTodoRequestContext(w, r)
	if !ok {
		return
	}
	item, ok := h.loadTodoRow(w, r, ctx, chi.URLParam(r, "id"))
	if !ok {
		return
	}
	assignees, err := h.loadTodoAssignees(r.Context(), item)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to load todo assignees")
		return
	}
	if !todoEditableBy(item, assignees, ctx.actorType, ctx.actorID, ctx.member) {
		writeError(w, http.StatusForbidden, "you cannot delete this todo")
		return
	}
	row, err := h.Queries.GetTodoItemByID(r.Context(), db.GetTodoItemByIDParams{ID: item.ID, WorkspaceID: item.WorkspaceID})
	if err != nil {
		writeError(w, http.StatusNotFound, "todo not found")
		return
	}
	if _, err := h.Queries.SoftDeleteTodoItem(r.Context(), db.SoftDeleteTodoItemParams{
		ID: item.ID, WorkspaceID: item.WorkspaceID,
	}); err != nil {
		writeError(w, http.StatusInternalServerError, "failed to delete todo")
		return
	}
	resp := todoResponseFromRecord(todoRecordFromGetRow(row), assignees, ctx.prefix)
	h.publishTodoEvent(protocol.EventTodoDeleted, ctx, resp)
	w.WriteHeader(http.StatusNoContent)
}

// --- Comment @mention integration -----------------------------------------

var commentMentionLinkRe = regexp.MustCompile(`\[@?([^\]]+)\]\(mention://[a-z]+/[0-9a-fA-F-]+\)`)

func stripLeadingMentionName(s string, sortedNames []string) (string, bool) {
	for _, name := range sortedNames {
		for _, prefix := range []string{"@" + name, name} {
			if strings.HasPrefix(s, prefix) {
				return strings.TrimSpace(strings.TrimLeft(s[len(prefix):], "、，,：: ")), true
			}
		}
	}
	return s, false
}

// commentTodoTitleForAssignees builds the todo title from comment Markdown:
// mention links become plain labels, leading salutations naming any of the
// assigned members (and connectors between consecutive leading mentions) are
// dropped, whitespace collapses to one line, and the result is capped at 140
// runes.
func commentTodoTitleForAssignees(content string, assigneeNames []string, identifier string) string {
	title := commentMentionLinkRe.ReplaceAllString(content, "$1")
	title = strings.TrimSpace(title)
	var names []string
	seenName := map[string]bool{}
	for _, n := range assigneeNames {
		n = strings.TrimSpace(n)
		if n != "" && !seenName[n] {
			seenName[n] = true
			names = append(names, n)
		}
	}
	sort.Slice(names, func(i, j int) bool {
		return len(names[i]) > len(names[j])
	})
	if len(names) > 0 {
		strippedAny := false
		for {
			if next, ok := stripLeadingMentionName(title, names); ok {
				title = next
				strippedAny = true
				continue
			}
			if strippedAny {
				matchedConnector := false
				for _, conn := range []string{"and ", "AND ", "And ", "& ", "和", "与"} {
					if strings.HasPrefix(title, conn) {
						afterConn := strings.TrimSpace(title[len(conn):])
						if next, ok := stripLeadingMentionName(afterConn, names); ok {
							title = next
							matchedConnector = true
							break
						}
					}
				}
				if matchedConnector {
					continue
				}
			}
			break
		}
	}
	// Keep the first line, then the first sentence on it.
	if idx := strings.IndexAny(title, "\r\n"); idx >= 0 {
		title = title[:idx]
	}
	title = strings.Join(strings.Fields(title), " ")
	if idx := strings.IndexAny(title, "。！？!?;；"); idx > 0 {
		title = strings.TrimSpace(title[:idx])
	}
	if utf8.RuneCountInString(title) > todoMaxTitleLen {
		runes := []rune(title)
		title = string(runes[:todoMaxTitleLen])
	}
	title = strings.TrimSpace(title)
	if title == "" {
		if identifier == "" {
			return "处理评论中的提及"
		}
		return "处理 " + identifier + " 中的评论提及"
	}
	return title
}

func commentTodoTitle(content, assigneeName, identifier string) string {
	if assigneeName == "" {
		return commentTodoTitleForAssignees(content, nil, identifier)
	}
	return commentTodoTitleForAssignees(content, []string{assigneeName}, identifier)
}

// createTodosForCommentMentions is the single place comment @mentions turn
// into todos. Mentioning multiple non-suppressed human members in one comment
// creates one multi-assignee todo; editing a comment later to add new members
// appends them to the existing comment_mention todo while preserving existing
// completion states. It returns the created/updated responses plus the member
// ids that received a todo_assigned notification, which the comment:created
// listener skips when it fans out `mentioned`.
func (h *Handler) createTodosForCommentMentions(
	ctx context.Context,
	issue db.Issue,
	comment db.Comment,
	authorType, authorID string,
	sourceTaskID pgtype.UUID,
	suppressIDs, createIDs []pgtype.UUID,
	createAll bool,
	noTodo bool,
) ([]TodoItemResponse, []string) {
	if authorType != "member" && authorType != "agent" {
		return nil, nil
	}
	if noTodo {
		return nil, nil
	}
	suppress := map[[16]byte]bool{}
	for _, id := range suppressIDs {
		if id.Valid {
			suppress[id.Bytes] = true
		}
	}
	explicit := map[[16]byte]bool{}
	for _, id := range createIDs {
		if id.Valid {
			explicit[id.Bytes] = true
		}
	}

	type commentTodoCandidate struct {
		userID pgtype.UUID
		member db.Member
	}
	var validCandidates []commentTodoCandidate
	seen := map[[16]byte]bool{}
	for _, mention := range util.ParseMentions(comment.Content) {
		if mention.Type != "member" {
			continue
		}
		id, err := parseUUIDChecked(mention.ID)
		if err != nil || !id.Valid || seen[id.Bytes] {
			continue
		}
		seen[id.Bytes] = true
		if authorType == "member" && mention.ID == authorID {
			continue
		}
		if suppress[id.Bytes] {
			continue
		}
		if authorType == "agent" {
			if !createAll && !explicit[id.Bytes] {
				continue
			}
		}
		member, found := h.todoAssignee(ctx, issue.WorkspaceID, uuidToString(id))
		if !found {
			continue
		}
		if issue.ProjectID.Valid {
			allowed, err := h.todoAssigneeCanSeeProject(ctx, issue.WorkspaceID, id, issue.ProjectID)
			if err != nil || !allowed {
				continue
			}
		}
		validCandidates = append(validCandidates, commentTodoCandidate{userID: id, member: member})
	}
	if len(validCandidates) == 0 {
		return nil, nil
	}

	existingTodos, err := h.Queries.ListCommentMentionTodoItems(ctx, db.ListCommentMentionTodoItemsParams{
		WorkspaceID:     issue.WorkspaceID,
		SourceCommentID: comment.ID,
	})
	if err != nil {
		slog.Warn("comment todo dedup lookup failed", "comment_id", uuidToString(comment.ID), "error", err)
		return nil, nil
	}
	alreadyAssigned := map[[16]byte]bool{}
	if len(existingTodos) > 0 {
		existingIDs := make([]pgtype.UUID, len(existingTodos))
		for i, t := range existingTodos {
			existingIDs[i] = t.ID
		}
		existingAssigneesMap, err := h.loadTodoAssigneesMap(ctx, issue.WorkspaceID, existingIDs)
		if err != nil {
			slog.Warn("comment todo assignees lookup failed", "comment_id", uuidToString(comment.ID), "error", err)
			return nil, nil
		}
		for _, t := range existingTodos {
			rows := existingAssigneesMap[t.ID.Bytes]
			if len(rows) == 0 && t.AssigneeUserID.Valid {
				alreadyAssigned[t.AssigneeUserID.Bytes] = true
			}
			for _, a := range rows {
				alreadyAssigned[a.UserID.Bytes] = true
			}
		}
	}

	var newCandidates []commentTodoCandidate
	for _, cand := range validCandidates {
		if alreadyAssigned[cand.userID.Bytes] {
			continue
		}
		newCandidates = append(newCandidates, cand)
	}
	if len(newCandidates) == 0 {
		return nil, nil
	}

	prefix := h.getIssuePrefix(ctx, issue.WorkspaceID)
	identifier := ""
	if prefix != "" {
		identifier = prefix + "-" + strconv.Itoa(int(issue.Number))
	}
	eventCtx := todoRequestContext{
		workspaceID: uuidToString(issue.WorkspaceID),
		wsUUID:      issue.WorkspaceID,
		actorType:   authorType,
		actorID:     authorID,
	}

	// Case A: comment already has a comment_mention todo; append newly mentioned
	// members to existingTodos[0] while preserving existing completion states.
	if len(existingTodos) > 0 {
		target := existingTodos[0]
		tx, err := h.TxStarter.Begin(ctx)
		if err != nil {
			slog.Warn("comment todo append begin tx failed", "comment_id", uuidToString(comment.ID), "error", err)
			return nil, nil
		}
		defer tx.Rollback(ctx)
		qtx := h.Queries.WithTx(tx)

		lockedTarget, err := qtx.LockTodoItemForUpdate(ctx, db.LockTodoItemForUpdateParams{
			ID:          target.ID,
			WorkspaceID: target.WorkspaceID,
		})
		if err != nil {
			slog.Warn("comment todo append lock failed", "comment_id", uuidToString(comment.ID), "error", err)
			return nil, nil
		}
		curAssignees, err := seedLegacyTodoAssigneeIfMissing(ctx, qtx, lockedTarget)
		if err != nil {
			slog.Warn("comment todo append load assignees failed", "comment_id", uuidToString(comment.ID), "error", err)
			return nil, nil
		}
		remaining := todoMaxAssignees - len(curAssignees)
		if remaining <= 0 {
			return nil, nil
		}
		if len(newCandidates) > remaining {
			newCandidates = newCandidates[:remaining]
		}
		nextPos := int32(0)
		for _, a := range curAssignees {
			if a.Position >= nextPos {
				nextPos = a.Position + 1
			}
		}
		addedAssignees := make([]pgtype.UUID, 0, len(newCandidates))
		for _, cand := range newCandidates {
			if _, err := qtx.UpsertTodoItemAssignee(ctx, db.UpsertTodoItemAssigneeParams{
				TodoID:      lockedTarget.ID,
				WorkspaceID: lockedTarget.WorkspaceID,
				UserID:      cand.userID,
				Position:    nextPos,
			}); err != nil {
				slog.Warn("comment todo append assignee failed", "comment_id", uuidToString(comment.ID), "error", err)
				return nil, nil
			}
			nextPos++
			addedAssignees = append(addedAssignees, cand.userID)
		}
		var updated db.TodoItem
		if lockedTarget.Status == todoStatusDone {
			updated, err = qtx.ReopenTodoItem(ctx, db.ReopenTodoItemParams{
				ID:          lockedTarget.ID,
				WorkspaceID: lockedTarget.WorkspaceID,
			})
		} else {
			updated, err = qtx.TouchTodoItemRevision(ctx, db.TouchTodoItemRevisionParams{
				ID:          lockedTarget.ID,
				WorkspaceID: lockedTarget.WorkspaceID,
			})
		}
		if err != nil {
			slog.Warn("comment todo append update failed", "comment_id", uuidToString(comment.ID), "error", err)
			return nil, nil
		}
		if err := tx.Commit(ctx); err != nil {
			slog.Warn("comment todo append commit failed", "comment_id", uuidToString(comment.ID), "error", err)
			return nil, nil
		}

		finalAssignees, _ := h.Queries.ListTodoItemAssignees(ctx, db.ListTodoItemAssigneesParams{
			WorkspaceID: issue.WorkspaceID,
			TodoID:      updated.ID,
		})
		row, err := h.Queries.GetTodoItemByID(ctx, db.GetTodoItemByIDParams{ID: updated.ID, WorkspaceID: issue.WorkspaceID})
		var resp TodoItemResponse
		if err == nil {
			resp = todoResponseFromRecord(todoRecordFromGetRow(row), finalAssignees, prefix)
		} else {
			resp = todoResponseFromRecord(todoRecordFromItem(updated), finalAssignees, prefix)
		}
		notified := make([]string, 0, len(addedAssignees))
		for _, assigneeID := range addedAssignees {
			notified = append(notified, uuidToString(assigneeID))
			h.deliverTodoAssigned(ctx, updated, assigneeID, authorType, authorID)
		}
		h.publishTodoEvent(protocol.EventTodoUpdated, eventCtx, resp)
		return []TodoItemResponse{resp}, notified
	}

	// Case B: new comment with 1 or more @members -> create one multi-assignee todo.
	if len(newCandidates) > todoMaxAssignees {
		newCandidates = newCandidates[:todoMaxAssignees]
	}
	assigneeNames := make([]string, 0, len(newCandidates))
	newAssignees := make([]pgtype.UUID, 0, len(newCandidates))
	for _, cand := range newCandidates {
		newAssignees = append(newAssignees, cand.userID)
		if user, err := h.Queries.GetUser(ctx, cand.member.UserID); err == nil && user.Name != "" {
			assigneeNames = append(assigneeNames, user.Name)
		}
	}

	position, err := h.Queries.GetMaxTodoItemPosition(ctx, issue.WorkspaceID)
	if err != nil {
		slog.Warn("comment todo positioning failed", "issue_id", uuidToString(issue.ID), "error", err)
		position = 0
	}
	// A comment mention todo inherits the issue's complete Project + Module +
	// Work Item + Cockpit Node ownership.
	issueOwnership := h.ownershipFromIssue(ctx, issue.WorkspaceID, issue)

	tx, err := h.TxStarter.Begin(ctx)
	if err != nil {
		slog.Warn("comment todo begin tx failed", "comment_id", uuidToString(comment.ID), "error", err)
		return nil, nil
	}
	defer tx.Rollback(ctx)
	qtx := h.Queries.WithTx(tx)

	number, err := qtx.NextTodoNumber(ctx, issue.WorkspaceID)
	if err != nil {
		slog.Warn("comment todo number allocation failed", "comment_id", uuidToString(comment.ID), "error", err)
		return nil, nil
	}
	item, err := qtx.CreateTodoItem(ctx, db.CreateTodoItemParams{
		ID:                  dbid.NewV7(),
		Number:              number,
		WorkspaceID:         issue.WorkspaceID,
		Title:               commentTodoTitleForAssignees(comment.Content, assigneeNames, identifier),
		Priority:            strToText("none"),
		Position:            position + 1000,
		Visibility:          strToText(todoVisibilityWorkspace),
		AssigneeUserID:      newAssignees[0],
		CreatorType:         authorType,
		CreatorID:           parseUUID(authorID),
		SourceTaskID:        sourceTaskID,
		SourceType:          strToText(todoSourceCommentMention),
		ProjectID:           issueOwnership.projectID,
		ModuleID:            issueOwnership.moduleID,
		LinkedWorkItemID:    issueOwnership.workItemID,
		LinkedCockpitNodeID: issueOwnership.cockpitNodeID,
		LinkedIssueID:       issue.ID,
		SourceCommentID:     comment.ID,
	})
	if err != nil {
		if isUniqueViolation(err) {
			return nil, nil
		}
		slog.Warn("comment todo creation failed", "comment_id", uuidToString(comment.ID), "error", err)
		return nil, nil
	}
	for idx, assigneeID := range newAssignees {
		if _, err := qtx.UpsertTodoItemAssignee(ctx, db.UpsertTodoItemAssigneeParams{
			TodoID:      item.ID,
			WorkspaceID: item.WorkspaceID,
			UserID:      assigneeID,
			Position:    int32(idx),
		}); err != nil {
			slog.Warn("comment todo assignee insert failed", "comment_id", uuidToString(comment.ID), "error", err)
			return nil, nil
		}
	}
	if err := tx.Commit(ctx); err != nil {
		slog.Warn("comment todo commit failed", "comment_id", uuidToString(comment.ID), "error", err)
		return nil, nil
	}

	finalAssignees, _ := h.Queries.ListTodoItemAssignees(ctx, db.ListTodoItemAssigneesParams{
		WorkspaceID: issue.WorkspaceID,
		TodoID:      item.ID,
	})
	row, err := h.Queries.GetTodoItemByID(ctx, db.GetTodoItemByIDParams{ID: item.ID, WorkspaceID: issue.WorkspaceID})
	var resp TodoItemResponse
	if err == nil {
		resp = todoResponseFromRecord(todoRecordFromGetRow(row), finalAssignees, prefix)
	} else {
		resp = todoResponseFromRecord(todoRecordFromItem(item), finalAssignees, prefix)
	}
	notified := make([]string, 0, len(newAssignees))
	for _, assigneeID := range newAssignees {
		notified = append(notified, uuidToString(assigneeID))
		h.deliverTodoAssigned(ctx, item, assigneeID, authorType, authorID)
	}
	h.publishTodoEvent(protocol.EventTodoCreated, eventCtx, resp)
	return []TodoItemResponse{resp}, notified
}
