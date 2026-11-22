---
name: approval-intercept
description: Install and verify the approval-intercept plugin — approvals from a Session the main Conversation is not showing arrive as a notice card with allow once, reject, and fall-back-to-the-official-card actions.
---

# Approval intercept

Use this bundle when a running Session keeps asking for approval while the user
is looking at another conversation, so the official card is rendered into a
column nobody is watching and the turn looks stuck.

## Install

1. Open **Plugins** in DSH.
2. **Add plugin** → choose `local-approval-intercept-1.0.0.tgz` from this bundle
   (or the `approval-intercept/` directory).
3. Confirm the new **Approval intercept** row is enabled.
4. Reload the page once: the Client half is not part of the page that was
   already open. Until a page reports, every request goes to the official card
   (a transparent fallback, not a failure).

## Use

Nothing to call. With the page on Session A, an approval raised by Session B
appears as a notice card in the top-left of the conversation window:

- **允许一次 / Allow once** answers the request once.
- **拒绝 / Reject** rejects it.
- **默认卡片 / Default card** hands the decision back to the official card and
  switches the page to Session B.
- Leaving the card alone for 120 seconds, swiping it left, clicking its body, or
  letting a newer card evict it also hands the decision back to the official
  card.

## Acceptance

- With the page on Session A, a `request_approval` (or any approval-requiring
  tool) in Session B raises a notice card naming the tool, reason and Session,
  and no official card appears in B's hidden column.
- Clicking **允许一次** in the notice resolves the request as `allowed-once`;
  the requesting tool continues without an extra turn or user message.
- Clicking **拒绝** resolves it as `rejected`.
- Clicking **默认卡片** switches the page to Session B and shows the official
  approval card there. Leaving the card alone for 120 seconds or swiping it left
  only hands the decision back to the official card; it never moves the view.
- With the page on Session B itself, the ordinary approval card appears and no
  notice is raised.
- Approvals raised by delegated subagents are not claimed by this plugin.
- Reload the page after install; before the first presence report the plugin
  deliberately delegates every request.
