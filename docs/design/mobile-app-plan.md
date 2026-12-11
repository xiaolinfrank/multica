# BayClaw Mobile App Plan (Issue #48)

> Architecture and phased delivery plan for the BayClaw mobile client, grounded in the current repository baseline (`apps/mobile/`, `packages/core/`, `server/`).

## 1. Product Positioning & Core Scenarios

Desktop and Web remain the primary workspace for deep authoring, multi-pane project cockpit editing, local agent orchestration (Herdr), and local Star runtime execution. The mobile app is positioned as a **high-frequency companion client for triage, communication, and decision-making on the go**:

| Scenario | Primary Actions | Target Latency / UX |
|---|---|---|
| **Anytime Agent & Team Chat** | Continue conversations with workspace agents (including built-in Cockpit Mika), switch sessions, send text/images, track streaming status | Re-open to last active session < 1s; realtime delta via WebSocket |
| **Todo Triage & Capture** | View Today / Assigned / Overdue todos, one-tap complete/reopen, quick-capture new todos with due date/priority/project, promote todo to issue | Full parity with `/api/todos` (which also syncs bidirectionally with Star) |
| **Inbox & Push Notifications** | Receive timely alerts for `@mentions`, assignments, agent replies, and status changes; swipe-to-read/archive/snooze | Native APNs/FCM push -> deep link directly into issue/chat/todo |
| **Project & Issue Follow-up** | Check My Issues, inspect issue details, review agent run transcripts, post comments/reactions, update status/assignee/priority, check Cockpit milestones & meetings | Read-heavy + quick state transitions; complex tables stay on Web/Desktop |

## 2. Baseline Audit: Reuse of Existing `apps/mobile`

A full audit of `apps/mobile/` shows that **~70% of the MVP foundation already exists** as a standalone Expo + React Native app importing only pure types/utilities/schemas from `@multica/core`:

### Already Implemented & Reusable
- **Verified Quality Baseline**: `pnpm --filter @multica/mobile typecheck`, `lint`, and `test` all pass cleanly today (**58/58 test files, 476/476 unit tests**, plus `scripts/ios-run.test.sh`).
- **Stack**: Expo SDK `~57.0.26`, React Native `0.86.3`, Expo Router `~57.0.24`, TanStack Query v5, Zustand v5, NativeWind v4, FlashList v2, Zod v4, `i18next` (`en`, `zh-Hans`, `zh-Hant`).
- **Auth & Session**: Bearer token stored in `expo-secure-store`, sliding session renewal (`/api/auth/refresh`), idempotent 401 cleanup, workspace slug persistence.
- **Realtime Sync**: Dedicated mobile `WSClient` (`apps/mobile/data/realtime/ws-client.ts`) using the existing `/ws` protocol (`{type:"auth", payload:{token}}`), jittered exponential backoff (`1s -> 30s`), `AppState` background pause / foreground resume, 25s text `ping`/`pong` heartbeat, and per-feature cache updaters (inbox, chat, issues, projects, todos, pins, presence, run transcripts).
- **Screens**:
  - Bottom tabs (`Inbox`, `My Issues`, `Chat`, `More`) with server-driven unread badges.
  - Full Issue CRUD, comments, emoji reactions, image/document attachments, pickers, and live agent run transcripts.
  - Full Team Todos list, detail, create, completion/reopen, recurrence/reminder/visibility pickers, and realtime updates.
  - Projects list/detail/create/edit, Agents list, Pins, global Search, and in-app Notification Preferences (`/api/notification-preferences`).

### Key Gaps to Close for BayClaw Mobile
1. **Cross-Platform (Android)**: `apps/mobile/app.config.ts` currently targets iOS only (`ios:` block only; tab bar uses Apple `sf:` SF Symbols; uses iOS-specific `ActionSheetIOS` and `formSheet` presentation).
2. **Authentication Flexibility**: Currently supports email OTP (`/auth/send-code` + `/auth/verify-code`) only. Self-hosted / enterprise BayClaw instances without public SMTP also use local password login (`/auth/local/login`) and benefit from Desktop-to-Mobile QR/session handoff.
3. **Server Endpoint & Network Reachability**: `EXPO_PUBLIC_API_URL` is currently baked at build time. Enterprise/self-hosted users need runtime server URL configuration (with validation) and a publicly trusted HTTPS endpoint (reverse proxy, VPN, or HTTPS tunnel) since mobile OS sandboxes do not run desktop PAC/local tunnel daemons.
4. **Native Push Notifications**: `expo-notifications` is not yet installed, and `server/` has no device-token table or APNs/FCM push dispatch worker.
5. **BayClaw-Specific Features**:
   - **Project Cockpit** (`/api/cockpit/*`): read-only overview of L1/L2/L3 execution plan progress, milestones, meetings, governance items, and quick entry into Cockpit Mika chat.
   - **Branding & Deep Links**: Rebrand from `Multica` (`ai.multica.mobile`, `multica://`) to BayClaw (`bayclaw://`, universal links / app links).
   - **Personal Assistant (Star) Boundary**: Star runs locally on the user's workstation (`127.0.0.1`). Mobile should NOT assume direct loopback reachability; Phase 1 connects Star workflows via shared BayClaw Team Todos and existing IM channels, while Phase 3 can evaluate an opt-in authenticated remote relay.

## 3. Technical Architecture & Decisions

### 3.1 Cross-Platform Strategy: Reuse `apps/mobile` (Expo + React Native)
- **Recommendation**: **Directly evolve `apps/mobile/`** rather than starting a separate Flutter/native/PWA rewrite.
- **Rationale**:
  - Already shares `@multica/core` types, Zod schemas, and WS event contracts with strict ESLint boundary enforcement.
  - Already ships production-grade chat, issues, inbox, projects, todos, Chinese (`zh-Hans`) localization, and mobile-hardened WebSocket sync.
  - Adding Android support on Expo SDK 57 is incremental: add `android:` config in `app.config.ts`, replace `sf:` tab icons with a cross-platform icon adapter (preserving SF Symbols on iOS and vector/Lucide/Material icons on Android), provide cross-platform sheet/action-menu fallbacks for `ActionSheetIOS`, and add Android CI/build scripts.

### 3.2 Authentication & Connectivity
- **Supported Sign-In Modes**:
  1. Email OTP (`/auth/send-code` -> `/auth/verify-code`) — existing.
  2. Local Email + Password (`/auth/local/login`) — dynamically shown based on `/auth/local/status` server capability probe.
  3. Server URL Selector on Login Screen — allows pointing one signed binary at staging/production/self-hosted HTTPS servers (persisted in SecureStore, strict `https://` enforcement in Release builds).
  4. Optional Phase 2: Desktop-to-Mobile short-lived QR login handoff (signed one-time exchange token) for zero-typing onboarding.
- **Network / TLS**:
  - Require standard CA-trusted HTTPS + WSS (`https://<host>`, `wss://<host>/ws`) reachable over corporate VPN or authenticated HTTPS edge proxy. Avoid requiring users to manually install custom root CAs on phones.

### 3.3 Native Push Notification Architecture
```text
BayClaw Server Event (Inbox item / Chat reply / Todo reminder / Mention)
  -> Check user notification_preferences (existing /api/notification-preferences)
  -> Enqueue push job (transactional outbox / async worker, deduplicated per user+entity)
  -> Resolve active rows in `mobile_push_tokens` (user_id, platform, token, device_id, app_env, last_seen_at)
  -> Dispatch via APNs (iOS) / FCM (Android) [or Expo Push Service in Phase 1]
  -> Payload carries minimal safe metadata (type, workspace_slug, resource_id, badge_count)
  -> Tap opens deep link `bayclaw://<workspace>/issue/<id>` or `/chat` or `/todo/<id>`
```
- **Server Additions Required**:
  - Migration (`9000`–`9999` fork range, no foreign keys, concurrent indexes): `mobile_push_tokens` table.
  - Authenticated endpoints: `POST /api/mobile/push-tokens` (register/refresh), `DELETE /api/mobile/push-tokens/{deviceId}` (revoke on logout/401).
  - Reuse existing `/api/notification-preferences` toggles (`system_notifications`, `chat_replies`, `assignments`, `mentions`, etc.) as the single source of truth for push eligibility.
  - Privacy-aware payloads: support redacting sensitive message bodies on lock screen if workspace policy requires it.

### 3.4 Data Sync & Offline Resilience
- **Server State**: TanStack Query + `WSClient` live patching (`data/realtime/*-ws-updaters.ts`). On every WS reconnect / foreground resume, invalidate affected workspace & account caches to recover missed events.
- **Drafts & Failure Recovery**: Keep existing Zustand persistent drafts (`chat-drafts-store`, `new-issue-draft-store`, `new-todo-draft-store`, `failed-comments-store`) and add query cache persistence (opt-in sanitized snapshot) for instant cold-start readability on flaky cellular networks.
- **Star <-> BayClaw <-> Mobile Sync**:
  - Team Todos already synchronize bidirectionally between Star and BayClaw (`/api/todos` + WS events), so todos created or checked off on mobile immediately reflect in Star and BayClaw Desktop.
  - Star personal sessions remain local-first in MVP; optional encrypted Star Relay is deferred to Phase 3 after core mobile adoption is proven.

## 4. MVP Scope & Phased Milestones

### Phase 0 — Foundation, Branding & Server Connectivity (1–2 weeks)
- Rebrand `apps/mobile` for BayClaw (app name, icon, splash, `bayclaw://` URL scheme, configurable server URL).
- Add `/auth/local/login` support alongside email OTP, gated by `/auth/local/status`.
- Add Android platform parity in `app.config.ts`, cross-platform icon/action-sheet adapters, and build scripts.
- Verify against a real BayClaw HTTPS server on both iOS Simulator/Device and Android Emulator/Device.

### Phase 1 — MVP Internal Beta (iOS TestFlight + Android APK) (2–3 weeks)
- **Core Tabs**:
  1. `Inbox`: unread summary badge, swipe actions, jump to issue/comment.
  2. `Todos` (promote from `More` or pin prominently alongside `My Issues`): today/overdue/all views, quick-add, one-tap complete, link to issues.
  3. `Chat`: workspace agents + built-in Cockpit Mika chat, streaming responses, image attachments, session switcher.
  4. `My Issues` & `More`: issues, projects, agents, global search, settings.
- **Native Push Notifications (v1)**:
  - `expo-notifications` registration + `mobile_push_tokens` server migration & API.
  - APNs + FCM dispatch for `@mentions`, assignments, agent chat replies, and todo reminders, with deep-link routing.
- **Distribution**: Automated CI builds for iOS TestFlight (internal group) and signed Android APK.

### Phase 2 — Project Cockpit & Team Collaboration Enhancements (2–3 weeks)
- **Cockpit Mobile Views (Read + Quick Actions)**:
  - Project Cockpit overview card (milestone progress, L1/L2/L3 status summary, risk/blocker highlights).
  - Meetings list & detail (read agendas/notes, view linked issues/todos).
  - Governance / approval & payment status read-only cards with quick comment/handoff.
- **Onboarding & Productivity**:
  - Desktop-to-Mobile QR login handoff.
  - Voice-to-text quick input in Chat and Todo capture.
  - Read-only document & artifact preview (via signed Cockpit download links).

### Phase 3 — Personal Assistant (Star) Remote Continuity & Offline Polish (Future)
- Evaluate opt-in authenticated Star Relay (or remote Star mode) so mobile users can chat with their personal Star assistant away from their desk without exposing loopback ports.
- Offline read cache & queued mutations for Todos and Comments with conflict-safe retry.
- iOS Widgets / Lock Screen quick capture & Android App Shortcuts.

## 5. Key Risks & Mitigations

| Risk | Impact | Mitigation |
|---|---|---|
| Self-hosted LAN TLS / self-signed CA rejected by iOS ATS & Android Network Security | App cannot reach server outside office or without manual cert install | Terminate public/VPN access behind a CA-trusted HTTPS gateway; keep self-signed bypass strictly dev-only |
| Upstream `apps/mobile` merge conflicts | Maintenance drag during future upstream syncs | Keep BayClaw extensions modular (`components/cockpit/`, `data/queries/cockpit.ts`, thin config overrides) and preserve `apps/mobile/AGENTS.md` boundaries |
| Push notification delivery on Mainland China Android devices (no GMS/FCM) | Missed notifications when app is backgrounded on domestic OEM phones | Abstract server push provider interface (`PushProvider`: APNs, FCM, optional vendor/UnifiedPush or DingTalk fallback) |
| iOS 7-day personal signing expiration | Internal testers locked out weekly | Enroll Apple Developer Program (TestFlight 90-day builds) before Phase 1 beta rollout |
