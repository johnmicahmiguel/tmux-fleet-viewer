#!/bin/sh
# tmux fleet viewer: Claude Code status hook (opt-in, see docs/hook.md).
#
# Claude Code runs this on session and turn events and passes the event as
# JSON on stdin. It writes one small status file per tmux pane:
#   ~/.local/state/tmux-fleet-viewer/status/pane-<N>.json
# It only ever writes its own status files. It never prints, never blocks,
# and always exits 0, so a failure cannot affect Claude.

{
  [ -n "${TMUX_PANE:-}" ] || exit 0
  pane_num=${TMUX_PANE#%}
  case "$pane_num" in ''|*[!0-9]*) exit 0 ;; esac

  dir="${FLEET_STATE_DIR:-$HOME/.local/state/tmux-fleet-viewer}/status"
  file="$dir/pane-$pane_num.json"

  # Read at most 64 KB of the event JSON.
  input=$(head -c 65536)
  field() {
    printf '%s' "$input" | tr '\n' ' ' | sed -n "s/.*\"$1\"[[:space:]]*:[[:space:]]*\"\([A-Za-z0-9_.-]*\)\".*/\1/p" | head -n 1
  }
  event=$(field hook_event_name)
  session_id=$(field session_id)
  ntype=$(field notification_type)

  case "$event" in
    SessionEnd) rm -f "$file"; exit 0 ;;
    SessionStart|Stop) status=idle ;;
    UserPromptSubmit|PreToolUse|PostToolUse|SubagentStop) status=working ;;
    PermissionRequest) status=waiting ;;
    Notification)
      case "$ntype" in
        idle_prompt) status=idle ;;
        permission_prompt|elicitation_dialog) status=waiting ;;
        *)
          # Older versions send no notification_type: a message about
          # permission means a dialog waits for you.
          if printf '%s' "$input" | grep -qi 'permission'; then status=waiting; else exit 0; fi ;;
      esac ;;
    *) exit 0 ;;
  esac

  # tmux server pid from $TMUX ("socket,pid,session"), to ignore files from an older tmux server.
  server_pid=$(printf '%s' "${TMUX:-}" | cut -d, -f2)
  case "$server_pid" in ''|*[!0-9]*) server_pid=0 ;; esac
  now=$(date +%s)

  mkdir -p "$dir" 2>/dev/null || exit 0
  tmp="$file.$$.tmp"
  printf '{"v":1,"pane":"%%%s","server_pid":%s,"event":"%s","status":"%s","session_id":"%s","at":%s}\n' \
    "$pane_num" "$server_pid" "$event" "$status" "$session_id" "$now" > "$tmp" && mv -f "$tmp" "$file"
} >/dev/null 2>&1
exit 0
