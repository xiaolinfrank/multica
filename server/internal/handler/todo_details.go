package handler

import (
	"context"
	"encoding/json"
	"fmt"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5/pgtype"

	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/dbid"
)

const todoRecurrenceKeyPrefix = "recurrence:"

var (
	todoCodePattern    = regexp.MustCompile(`(?i)^TD-([1-9][0-9]{0,7})$`)
	todoDueTimePattern = regexp.MustCompile(`^([01][0-9]|2[0-3]):[0-5][0-9]$`)
	todoControlChars   = regexp.MustCompile(`[\x00-\x1f\x7f]`)
	todoShanghai       = time.FixedZone("Asia/Shanghai", 8*60*60)
)

func parseTodoNumber(raw string) pgtype.Int4 {
	match := todoCodePattern.FindStringSubmatch(raw)
	if match == nil {
		return pgtype.Int4{}
	}
	number, _ := strconv.ParseInt(match[1], 10, 32)
	return pgtype.Int4{Int32: int32(number), Valid: true}
}

func parseTodoDueTime(raw string) (string, bool) {
	return raw, todoDueTimePattern.MatchString(raw)
}

func parseTodoRemindAt(raw string) (pgtype.Timestamptz, bool) {
	// time.Parse accepts fractional seconds with the RFC3339 layout as well.
	instant, err := time.Parse(time.RFC3339, raw)
	return pgtype.Timestamptz{Time: instant, Valid: err == nil}, err == nil
}

type todoSubtaskInput struct {
	ID    string `json:"id"`
	Title string `json:"title"`
	Done  bool   `json:"done"`
}

func normalizeTodoSubtasks(raw []todoSubtaskInput) ([]TodoSubtask, string) {
	if len(raw) > todoMaxSubtasks {
		return nil, fmt.Sprintf("subtasks must contain at most %d entries", todoMaxSubtasks)
	}
	subtasks := make([]TodoSubtask, 0, len(raw))
	for _, subtask := range raw {
		title := strings.TrimSpace(subtask.Title)
		if title == "" || todoControlChars.MatchString(subtask.Title) || utf8.RuneCountInString(title) > todoMaxSubtaskTitleLen {
			return nil, fmt.Sprintf("subtask titles must contain 1 to %d characters and no control characters", todoMaxSubtaskTitleLen)
		}
		id := subtask.ID
		if id == "" {
			id = dbid.NewV7().String()
		}
		subtasks = append(subtasks, TodoSubtask{ID: id, Title: title, Done: subtask.Done})
	}
	return subtasks, ""
}

func decodeTodoSubtasks(raw []byte) []TodoSubtask {
	var subtasks []TodoSubtask
	if json.Unmarshal(raw, &subtasks) != nil || subtasks == nil {
		return []TodoSubtask{}
	}
	return subtasks
}

func normalizeTodoTags(raw []string) ([]string, string) {
	if len(raw) > todoMaxTags {
		return nil, fmt.Sprintf("tags must contain at most %d entries", todoMaxTags)
	}
	tags := make([]string, 0, len(raw))
	seen := make(map[string]bool, len(raw))
	for _, value := range raw {
		tag := strings.TrimSpace(value)
		if tag == "" || todoControlChars.MatchString(value) || utf8.RuneCountInString(tag) > todoMaxTagLen {
			return nil, fmt.Sprintf("tags must contain 1 to %d characters and no control characters", todoMaxTagLen)
		}
		if !seen[tag] {
			seen[tag] = true
			tags = append(tags, tag)
		}
	}
	return tags, ""
}

type todoDetailsInput struct {
	DueTime    *string             `json:"due_time"`
	RemindAt   *string             `json:"remind_at"`
	Recurrence *string             `json:"recurrence"`
	Subtasks   *[]todoSubtaskInput `json:"subtasks"`
	Tags       *[]string           `json:"tags"`
}

type todoDetails struct {
	dueTime    pgtype.Text
	remindAt   pgtype.Timestamptz
	recurrence pgtype.Text
	subtasks   []byte
	tags       []string
}

func (input todoDetailsInput) parse() (todoDetails, string) {
	var details todoDetails
	if input.DueTime != nil {
		dueTime, ok := parseTodoDueTime(*input.DueTime)
		if !ok {
			return todoDetails{}, "due_time must be HH:mm (24-hour time)"
		}
		details.dueTime = strToText(dueTime)
	}
	if input.RemindAt != nil {
		remindAt, ok := parseTodoRemindAt(*input.RemindAt)
		if !ok {
			return todoDetails{}, "remind_at must be an RFC3339 timestamp"
		}
		details.remindAt = remindAt
	}
	if input.Recurrence != nil {
		switch *input.Recurrence {
		case "none", "daily", "weekdays", "weekly", "monthly":
			details.recurrence = strToText(*input.Recurrence)
		default:
			return todoDetails{}, "invalid recurrence"
		}
	}
	if input.Subtasks != nil {
		subtasks, message := normalizeTodoSubtasks(*input.Subtasks)
		if message != "" {
			return todoDetails{}, message
		}
		// TodoSubtask contains only JSON primitives.
		details.subtasks, _ = json.Marshal(subtasks)
	}
	if input.Tags != nil {
		tags, message := normalizeTodoTags(*input.Tags)
		if message != "" {
			return todoDetails{}, message
		}
		details.tags = tags
	}
	return details, ""
}

func nextTodoDate(base time.Time, recurrence string) time.Time {
	switch recurrence {
	case "weekdays":
		switch base.Weekday() {
		case time.Friday:
			return base.AddDate(0, 0, 3)
		case time.Saturday:
			return base.AddDate(0, 0, 2)
		}
	case "weekly":
		return base.AddDate(0, 0, 7)
	case "monthly":
		year, month, day := base.Date()
		lastDay := time.Date(year, month+2, 0, 0, 0, 0, 0, base.Location()).Day()
		return time.Date(year, month+1, min(day, lastDay), 0, 0, 0, 0, base.Location())
	}
	return base.AddDate(0, 0, 1)
}

// createTodoRecurrence runs while the completed row is locked. The successor
// and all its assignees commit together with the completion.
func createTodoRecurrence(ctx context.Context, qtx *db.Queries, item db.TodoItem, assignees []db.TodoItemAssignee) (db.TodoItem, error) {
	key := strToText(todoRecurrenceKeyPrefix + uuidToString(item.ID))
	exists, err := qtx.HaveTodoRecurrenceSuccessor(ctx, db.HaveTodoRecurrenceSuccessorParams{
		WorkspaceID: item.WorkspaceID, IdempotencyKey: key,
	})
	if err != nil || exists {
		return db.TodoItem{}, err
	}

	base := item.CompletedAt.Time.In(todoShanghai)
	if item.DueDate.Valid {
		base = item.DueDate.Time
	}
	year, month, day := base.Date()
	base = time.Date(year, month, day, 0, 0, 0, 0, todoShanghai)
	nextDate := nextTodoDate(base, item.Recurrence)
	remindAt := item.RemindAt
	if remindAt.Valid {
		remindAt.Time = remindAt.Time.Add(nextDate.Sub(base))
	}
	subtasks := decodeTodoSubtasks(item.Subtasks)
	for i := range subtasks {
		subtasks[i].Done = false
	}
	subtasksJSON, _ := json.Marshal(subtasks)

	number, err := qtx.NextTodoNumber(ctx, item.WorkspaceID)
	if err != nil {
		return db.TodoItem{}, err
	}
	position, err := qtx.GetMaxTodoItemPosition(ctx, item.WorkspaceID)
	if err != nil {
		return db.TodoItem{}, err
	}
	next, err := qtx.CreateTodoItem(ctx, db.CreateTodoItemParams{
		ID: dbid.NewV7(), WorkspaceID: item.WorkspaceID, Number: number,
		Title: item.Title, Notes: item.Notes, Priority: strToText(item.Priority),
		DueDate: pgtype.Date{Time: nextDate, Valid: true}, DueTime: item.DueTime, RemindAt: remindAt,
		Recurrence: strToText(item.Recurrence), Subtasks: subtasksJSON, Tags: item.Tags,
		Position: position + 1000, Visibility: strToText(item.Visibility), AssigneeUserID: item.AssigneeUserID,
		CreatorType: item.CreatorType, CreatorID: item.CreatorID, SourceType: strToText(item.SourceType),
		// The source comment identifies the original assignment and is unique per assignee.
		SourceTaskID: item.SourceTaskID,
		ProjectID:    item.ProjectID, ModuleID: item.ModuleID, LinkedIssueID: item.LinkedIssueID,
		LinkedMeetingID: item.LinkedMeetingID, LinkedWorkItemID: item.LinkedWorkItemID,
		LinkedCockpitNodeID: item.LinkedCockpitNodeID, IdempotencyKey: key,
	})
	if err != nil {
		return db.TodoItem{}, err
	}
	for _, assignee := range assignees {
		if err := qtx.SeedTodoItemAssignee(ctx, db.SeedTodoItemAssigneeParams{
			TodoID: next.ID, WorkspaceID: next.WorkspaceID, UserID: assignee.UserID, Position: assignee.Position,
		}); err != nil {
			return db.TodoItem{}, err
		}
	}
	return next, nil
}
