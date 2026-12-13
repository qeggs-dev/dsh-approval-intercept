---
name: approval-intercept
description: Install and verify approval-intercept — the official approval card displays first, and a companion notice allows, rejects, or asks the current Session to explain an approval whose card sits outside the main view.
---

# Approval intercept

Use this bundle when a Session's approval card is displayed in a conversation
column the user is not looking at. The plugin never replaces the card: it adds
a companion notice with allow / reject / ask actions.

## Install

1. Open **Plugins** in DSH.
2. **Add plugin** → choose `local-approval-intercept-1.1.1.tgz` from this bundle
   (or the `approval-intercept/` directory).
3. Confirm the new **审批拦截** row is enabled.
4. Reload the page once: the Client half is not part of the page that was
   already open.
5. After changing Host code, `remove_bundle` → `install_bundle` swaps the module
   generation (a plain reinstall of the same package does not).

## Use

Nothing to call. With the page on Session A, an approval raised by Session B
(already opened at least once, so its card exists) produces a notice card in
the top-left of the conversation window after the card has rendered:

- **允许一次 / Allow once** answers B's card with `allowed-once`.
- **拒绝 / Reject** answers it with `rejected`.
- **在当前会话询问 / Ask here** sends a user-role message into Session A; its
  AI explains what B's request means. An idle Session wakes; a running Session
  receives it at its next step.

Ignoring the notice for 120 seconds, swiping it left, or answering B's card
directly only withdraws the notice; the card stays in charge.

## Acceptance

- The official approval card is visible first; the notice appears about a
  second later, not instead of the card.
- Clicking **允许一次** resolves the pending card (`outcome=allowed-once`) and
  the notice disappears from every open page.
- Clicking **拒绝** resolves it as `rejected`.
- Clicking **在当前会话询问** adds one user-role message to the Session the user
  is viewing (visible in its context even while it is running), and leaves the
  approval card answerable.
- Answering the card directly withdraws the notice.
- A card in the main Session raises no notice; a Session never opened in any
  page has no card and therefore no notice (the request fails closed as before).
- No extra message is injected into the Session that raised the approval when a
  notice button is used.
