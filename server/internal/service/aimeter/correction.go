package aimeter

import (
	"context"
	"encoding/json"
	"errors"
	"math"
	"regexp"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
)

var (
	ErrInvalidEvidence = errors.New("invalid metering evidence")
	ErrRevision        = errors.New("stale metering revision or conflicting evidence")
	decimalAmount      = regexp.MustCompile(`^[0-9]{1,30}(\.[0-9]{1,18})?$`)
)

// Correction replaces one absolute snapshot. It does not deliver a result,
// start another call, or promote an interrupted user request to a success.
type Correction struct {
	OperationID, SubjectID, OperatorID pgtype.UUID
	Expected                           int
	EvidenceID                         string
	Values                             Values
	Resolve                            string
}

func (v Values) validFor(service string, user bool, success bool) bool {
	if v.Quality == "unavailable" {
		return v == (Values{Quality: "unavailable"})
	}
	if v.Quality != "reported" {
		return false
	}
	var present bool
	for _, n := range []*int64{v.InputTokens, v.OutputTokens, v.TotalTokens, v.CacheReadTokens, v.CacheWriteTokens, v.ReasoningTokens, v.SearchCalls, v.ResultCount, v.ToolSearchCalls, v.ImageCalls, v.RequestedImages, v.GeneratedImages, v.ReturnedImages} {
		if n != nil {
			if *n < 0 {
				return false
			}
			present = true
		}
	}
	if v.ProviderAmount != "" || v.ProviderUnit != "" {
		if user || !decimalAmount.MatchString(v.ProviderAmount) {
			return false
		}
		switch v.ProviderUnit {
		case "tavily_credit", "credit", "token", "search", "image":
		default:
			return false
		}
		present = true
	}
	if !present {
		return false
	}
	if v.InputTokens != nil && v.OutputTokens != nil {
		if *v.InputTokens > math.MaxInt64-*v.OutputTokens || v.TotalTokens == nil || *v.InputTokens+*v.OutputTokens != *v.TotalTokens {
			return false
		}
	}
	if v.TotalTokens != nil && ((v.InputTokens != nil && *v.InputTokens > *v.TotalTokens) || (v.OutputTokens != nil && *v.OutputTokens > *v.TotalTokens)) {
		return false
	}
	if v.CacheReadTokens != nil || v.CacheWriteTokens != nil {
		if v.InputTokens == nil {
			return false
		}
		remain := *v.InputTokens
		if v.CacheReadTokens != nil {
			remain -= *v.CacheReadTokens
		}
		if remain < 0 || (v.CacheWriteTokens != nil && *v.CacheWriteTokens > remain) {
			return false
		}
	}
	if v.ReasoningTokens != nil && (v.OutputTokens == nil || *v.ReasoningTokens > *v.OutputTokens) {
		return false
	}
	if service != "image" && (v.RequestedImages != nil || v.GeneratedImages != nil || v.ReturnedImages != nil || v.ImageCalls != nil) {
		return false
	}
	if service != "search" && (v.SearchCalls != nil || v.ResultCount != nil) {
		return false
	}
	if service == "embedding" && (v.OutputTokens != nil || v.ReasoningTokens != nil || (v.TotalTokens != nil && v.InputTokens != nil && *v.TotalTokens != *v.InputTokens)) {
		return false
	}
	if !user {
		return v.ReturnedImages == nil && v.ImageCalls == nil && v.RequestedImages == nil && (v.SearchCalls == nil || *v.SearchCalls == 1)
	}
	if !success {
		return false
	}
	switch service {
	case "llm", "embedding":
		return v.TotalTokens != nil
	case "image":
		return v.ImageCalls != nil && *v.ImageCalls == 1 && v.ReturnedImages != nil && *v.ReturnedImages > 0 && v.GeneratedImages == nil &&
			v.TotalTokens == nil && v.InputTokens == nil && v.OutputTokens == nil && v.ToolSearchCalls == nil
	case "search":
		return v.SearchCalls != nil && *v.SearchCalls == 1 && v.TotalTokens == nil && v.InputTokens == nil && v.OutputTokens == nil && v.ToolSearchCalls == nil
	}
	return false
}

func (s Store) Correct(ctx context.Context, c Correction) (int, error) {
	if !c.OperatorID.Valid || !c.OperationID.Valid || !c.SubjectID.Valid || c.Expected < 0 || c.Expected >= math.MaxInt32 || len(c.EvidenceID) > 256 || strings.TrimSpace(c.EvidenceID) == "" {
		return 0, ErrInvalidEvidence
	}
	digest := ReceiptDigest(c.EvidenceID)
	var revision int
	err := pgx.BeginFunc(ctx, s.Tx, func(tx pgx.Tx) error {
		var service, status, delivery string
		var at, now time.Time
		if err := tx.QueryRow(ctx, `SELECT service_type,status,delivery,accepted_at,clock_timestamp()
 FROM ai_gateway_operation WHERE id=$1 FOR UPDATE`, c.OperationID).Scan(&service, &status, &delivery, &at, &now); err != nil {
			return err
		}
		user := c.SubjectID == c.OperationID
		if !user {
			if err := tx.QueryRow(ctx, `SELECT status FROM ai_gateway_attempt WHERE id=$1 AND operation_id=$2 FOR UPDATE`, c.SubjectID, c.OperationID).Scan(&status); err != nil {
				return err
			}
		}
		if status == "pending" || status == "in_progress" {
			return ErrRevision
		}
		if !c.Values.validFor(service, user, status == "completed" && delivery == "complete") {
			return ErrInvalidEvidence
		}
		var latest int
		var matches bool
		var previous []byte
		if err := tx.QueryRow(ctx, `SELECT coalesce(max(m.revision),0),coalesce(bool_or(m.evidence_key=$2),false),
 (SELECT jsonb_strip_nulls(to_jsonb(x)-ARRAY['operation_id','subject_id','revision','evidence_key','reason','recorded_at','operator_id','schema_version','provider_amount']
 || jsonb_build_object('provider_amount',x.provider_amount::text)) FROM ai_gateway_measurement x WHERE x.subject_id=$1 AND x.evidence_key=$2)
 FROM ai_gateway_measurement m WHERE m.subject_id=$1`, c.SubjectID, digest).Scan(&latest, &matches, &previous); err != nil {
			return err
		}
		if matches {
			var old Values
			if err := json.Unmarshal(previous, &old); err != nil {
				return err
			}
			oldJSON, _ := json.Marshal(old)
			newJSON, _ := json.Marshal(c.Values)
			if string(oldJSON) != string(newJSON) || (c.Resolve != "" && c.Resolve != status) {
				return ErrRevision
			}
			return tx.QueryRow(ctx, `SELECT revision FROM ai_gateway_measurement WHERE subject_id=$1 AND evidence_key=$2`, c.SubjectID, digest).Scan(&revision)
		}
		if c.Expected != latest {
			return ErrRevision
		}
		if status == "unknown" {
			switch {
			case user && (c.Resolve == "failed" || c.Resolve == "interrupted"):
				_, err := tx.Exec(ctx, `UPDATE ai_gateway_operation SET status=$2,delivery=CASE WHEN $2::text='failed' THEN 'not_started' ELSE 'interrupted' END WHERE id=$1`, c.OperationID, c.Resolve)
				if err != nil {
					return err
				}
			case !user && (c.Resolve == "completed" || c.Resolve == "failed" || c.Resolve == "interrupted" || c.Resolve == "not_sent" && c.Values.Quality == "unavailable"):
				_, err := tx.Exec(ctx, `UPDATE ai_gateway_attempt SET status=$2 WHERE id=$1`, c.SubjectID, c.Resolve)
				if err != nil {
					return err
				}
			default:
				return ErrInvalidEvidence
			}
		} else if c.Resolve != "" {
			return ErrInvalidEvidence
		}
		revision = latest + 1
		if err := insertSnapshot(ctx, tx, c.OperationID, c.SubjectID, revision, c.Values, "operator", digest, c.OperatorID); err != nil {
			return err
		}
		if user && s.Policy != nil {
			if err := s.Policy.Reconcile(ctx, tx, c.OperationID, revision); err != nil {
				return err
			}
		}
		if at.Before(now.UTC().Truncate(24 * time.Hour)) {
			return RollupDay(ctx, tx, at)
		}
		return nil
	})
	return revision, err
}
