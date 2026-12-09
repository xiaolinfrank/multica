package main

import (
	"crypto/sha256"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/google/uuid"
	"github.com/multica-ai/multica/server/internal/service"
	dbfx "github.com/multica-ai/multica/server/internal/testutil"
	"github.com/multica-ai/multica/server/internal/util"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

var privateCockpitFixtureHash = strings.Repeat("a", 64)

func (f *privateRouteFixture) cockpitModule() string {
	return f.once("cockpit-module", func() string {
		return f.fx.Module(f.t, f.projectID, "Private module")
	})
}

func (f *privateRouteFixture) cockpitNode() string {
	return f.once("cockpit-node", func() string {
		root := f.fx.Insert(f.t, "cockpit_node", dbfx.Cols{
			"workspace_id": f.fx.WorkspaceID, "cockpit_id": f.shared.cockpitID,
			"code": uuid.NewString(), "name": "Private root", "project_id": f.projectID,
		})
		group := f.fx.Insert(f.t, "cockpit_node", dbfx.Cols{
			"workspace_id": f.fx.WorkspaceID, "cockpit_id": f.shared.cockpitID, "parent_id": root,
			"code": uuid.NewString(), "name": "Private group", "project_id": f.projectID, "module_id": f.cockpitModule(),
		})
		return f.fx.Insert(f.t, "cockpit_node", dbfx.Cols{
			"workspace_id": f.fx.WorkspaceID, "cockpit_id": f.shared.cockpitID, "parent_id": group,
			"code": uuid.NewString(), "name": "Private leaf",
		})
	})
}

func (f *privateRouteFixture) cockpitFinance(kind string) string {
	return f.once(kind, func() string {
		cols := dbfx.Cols{"workspace_id": f.fx.WorkspaceID, "node_id": f.cockpitNode()}
		if kind == "milestone" {
			cols["cockpit_id"] = f.shared.cockpitID
		}
		return f.fx.Insert(f.t, "cockpit_"+kind, cols)
	})
}

func (f *privateRouteFixture) cockpitMeeting() string {
	return f.once("meeting", func() string {
		return f.fx.Insert(f.t, "cockpit_meeting", dbfx.Cols{
			"workspace_id": f.fx.WorkspaceID, "cockpit_id": f.shared.cockpitID, "title": "Workspace meeting",
		})
	})
}

func (f *privateRouteFixture) acceptanceRequest() string {
	return f.once("acceptance", func() string {
		return f.fx.Insert(f.t, "cockpit_acceptance_request", dbfx.Cols{
			"id": uuid.NewString(), "workspace_id": f.fx.WorkspaceID, "node_id": f.cockpitNode(), "request_key": uuid.NewString(),
			"request_hash": privateCockpitFixtureHash, "evidence_hash": privateCockpitFixtureHash, "criteria_revision": 1,
			"reviewer_id": f.shared.insiderID, "review_issue_id": f.issue(), "created_by": f.shared.insiderID,
		})
	})
}

func (f *privateRouteFixture) cockpitChange() string {
	return f.once("cockpit-change", func() string {
		return f.fx.Insert(f.t, "cockpit_pending_change", dbfx.Cols{
			"workspace_id": f.fx.WorkspaceID, "cockpit_id": f.shared.cockpitID,
			"node_id": f.cockpitNode(), "field": "note", "new_value": "Private proposal",
		})
	})
}

func (f *privateRouteFixture) artifact() string {
	return f.once("artifact", func() string {
		module := f.fx.Module(f.t, f.projectID, "Private artifact module")
		return f.fx.Insert(f.t, "cockpit_artifact", dbfx.Cols{
			"id": uuid.NewString(), "workspace_id": f.fx.WorkspaceID, "owner_node_id": f.cockpitNode(), "project_id": f.projectID, "module_id": module,
			"source_issue_id": f.issue(), "authorized_producer_issue_id": f.issue(), "creation_key": uuid.NewString(),
			"request_hash": privateCockpitFixtureHash, "created_by": f.shared.insiderID, "title": "Private artifact", "reviewer_id": f.shared.insiderID,
		})
	})
}

func (f *privateRouteFixture) artifactVersion() string {
	return f.once("artifact-version", func() string {
		id := uuid.NewString()
		key := "workspaces/" + f.fx.WorkspaceID + "/artifact-versions/" + id + "/fixture.txt"
		path := filepath.Join(f.shared.uploadDir, filepath.FromSlash(key))
		body := []byte("Fixed artifact fixture")
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			f.t.Fatal(err)
		}
		if err := os.WriteFile(path, body, 0o600); err != nil {
			f.t.Fatal(err)
		}
		return f.fx.Insert(f.t, "cockpit_artifact_version", dbfx.Cols{
			"id": id, "workspace_id": f.fx.WorkspaceID, "artifact_id": f.artifact(), "version_number": 1,
			"submission_key": uuid.NewString(), "request_hash": privateCockpitFixtureHash, "producer_issue_id": f.issue(),
			"producer_issue_identifier": "TEST-1", "producer_issue_title": "Private issue", "payload_kind": "attachment", "source_attachment_id": f.attachment(),
			"storage_key": key, "object_url": "/uploads/" + key, "filename": "fixture.txt", "content_type": "text/plain",
			"size_bytes": len(body), "content_hash": fmt.Sprintf("%x", sha256.Sum256(body)), "capture_status": "ready", "reviewer_id": f.shared.insiderID,
			"submitted_by_type": "member", "submitted_by_id": f.shared.insiderID, "submitted_by_user_id": f.shared.insiderID,
		})
	})
}

func (f *privateRouteFixture) artifactReference() string {
	return f.once("artifact-reference", func() string {
		return f.fx.Insert(f.t, "cockpit_artifact_node_reference", dbfx.Cols{
			"id": uuid.NewString(), "workspace_id": f.fx.WorkspaceID, "artifact_id": f.artifact(), "version_id": f.artifactVersion(),
			"node_id": f.cockpitNode(), "target_label": "Private node", "purpose": "reference",
			"reference_key": uuid.NewString(), "request_hash": privateCockpitFixtureHash, "created_by": f.shared.insiderID,
		})
	})
}

func (f *privateRouteFixture) inputPrincipal() service.CockpitInputRead {
	return service.CockpitInputRead{WorkspaceID: toPgUUID(f.t, f.fx.WorkspaceID), CredentialOwnerID: toPgUUID(f.t, f.shared.insiderID), ActorSource: "human"}
}

func (f *privateRouteFixture) input() string {
	return f.once("input", func() string {
		key := uuid.NewString()
		created, err := f.shared.issues.CreateCockpitInput(f.t.Context(), f.inputPrincipal(), service.CockpitInputCreateInput{
			CommandKey: key, Title: "Private input", ProjectID: &f.projectID,
		})
		if err != nil {
			f.t.Fatalf("create Cockpit input: %v", err)
		}
		id := created.Receipt.InputID
		f.fx.Cleanup(f.t, "DELETE FROM cockpit_input WHERE id = $1", id)
		f.ids["input-command"] = key
		return id
	})
}

func (f *privateRouteFixture) inputVersion() string {
	return f.once("input-version", func() string {
		key := uuid.NewString()
		size := int64(2)
		p := service.CockpitInputQuery{CockpitInputRead: f.inputPrincipal(), InputID: toPgUUID(f.t, f.input())}
		result, err := f.shared.issues.SubmitCockpitInputVersion(f.t.Context(), p, service.CockpitInputVersionSubmitInput{
			CommandKey: key, ExpectedRevision: 1,
			Source: service.CockpitInputSourceInput{Kind: "upload", Upload: &service.CockpitInputUploadSource{Filename: "fixture.txt", ContentType: "text/plain", SizeBytes: &size}},
		})
		if err != nil {
			f.t.Fatalf("create Cockpit input version: %v", err)
		}
		id := result.Receipt.VersionID
		f.fx.Cleanup(f.t, "DELETE FROM cockpit_input_version WHERE id = $1", id)
		f.fx.Cleanup(f.t, "DELETE FROM cockpit_input_transfer WHERE version_id = $1", id)
		f.ids["input-version-command"] = key
		f.ids["input-transfer"] = *result.Receipt.TransferID
		return id
	})
}

func (f *privateRouteFixture) inputTransferCommand() string {
	f.inputVersion()
	transfer, err := f.shared.issues.Queries.GetCockpitInputTransfer(f.t.Context(), db.GetCockpitInputTransferParams{
		WorkspaceID: toPgUUID(f.t, f.fx.WorkspaceID), InputID: toPgUUID(f.t, f.input()), VersionID: toPgUUID(f.t, f.inputVersion()), ID: toPgUUID(f.t, f.ids["input-transfer"]),
	})
	if err != nil {
		f.t.Fatalf("load Cockpit input transfer: %v", err)
	}
	return util.UUIDToString(transfer.CommandKey)
}

func (f *privateRouteFixture) manifestVersion() string {
	return f.once("manifest-version", func() string {
		key := uuid.NewString()
		p := service.CockpitInputQuery{CockpitInputRead: f.inputPrincipal(), IssueID: toPgUUID(f.t, f.issue())}
		result, err := f.shared.issues.SaveCockpitInputManifest(f.t.Context(), p, service.CockpitInputManifestSaveInput{
			CommandKey: key, Items: []service.CockpitInputManifestItemInput{},
		})
		if err != nil {
			f.t.Fatalf("create Cockpit issue input manifest: %v", err)
		}
		f.fx.Cleanup(f.t, "DELETE FROM cockpit_issue_input_manifest_version WHERE id = $1", result.Receipt.ManifestVersionID)
		f.fx.Cleanup(f.t, "DELETE FROM cockpit_issue_input_manifest WHERE issue_id = $1", f.issue())
		f.ids["manifest-command"] = key
		return result.Receipt.ManifestVersionID
	})
}
