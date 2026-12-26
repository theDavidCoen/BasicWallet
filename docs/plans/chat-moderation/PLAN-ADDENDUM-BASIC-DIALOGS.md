# Addendum: Basic dialogs for app-owned alerts

Status: implementation addendum. This note does not rewrite `PLAN.md`.
Branch: `cursor/chat-moderation-c58f`.
Date: 2026-12-26.

## Why this change exists

David tested the signed APK of PR #46 at `7fe709487eda6d9d09f03cde32e95fbab616ed77`. Long-pressing a chat opened a gray Android dialog titled with the contact name. The dialog showed Archive or Unarchive, Delete conversation, and Block sender. Cancel was missing. Tapping outside the dialog and pressing Android Back did not close it.

The guess is confirmed in the React Native Android `Alert` implementation used by this app (`react-native` 0.86.3, `Libraries/Alert/Alert.js`):

- `cancelable` defaults to `false` unless the caller passes `cancelable: true`.
- The button list is cut with `buttons.slice(0, 3)`, so a fourth button is dropped.
- The chat list menu passes four buttons, with Cancel last, so Android drops Cancel and leaves a dialog that cannot be dismissed.

`PasskeyProgressScreen` `offerRestoreAfterCancel` also passes four buttons including Cancel. Only `SendScreen` `confirmAmountBump` passed `cancelable: true`. The app has no `Alert.prompt` and no `ActionSheetIOS`.

## Shared Basic dialog

App-owned `Alert.alert` calls now go through `app/src/ui/basicAlert.ts`. `BasicDialogHost` in `App.tsx` renders a Basic bottom sheet: dark background, white border, grabber, JetBrains Mono, and full-width actions. Every button is shown, including Cancel. Cancel is ordered last.

Ordinary menus, confirmations, and informational or error alerts can be dismissed by outside tap or Android Back. Dismiss is cancellation. It never runs a confirm or destructive callback. If the dialog has a Cancel button, dismiss runs that Cancel callback and any `onDismiss` handler.

A dialog stays open until its button is pressed when it has one button whose `onPress` continues the flow, or when the caller sets `cancelable: false`. Two or more actions with no Cancel also stay open until an explicit choice. Wallet, payment, security, identity, backup, and factory reset dismissals never confirm or execute the sensitive action.

A short lock after each dialog change stops the same tap from pressing the next confirmation.

## Expanded scope

The first fix covered chat list, Archived, thread header, messages, `#bluetooth`, blocked senders, and invites. David then asked to restyle every other existing app-owned menu and dialog that still used the classic Android look. That later request replaces the earlier instruction to leave unrelated dialogs unchanged.

Call sites keep their current text, callbacks, and security checks. Only the `Alert` import changes, plus the shared host. Storage, blocking, deletion, payment, and identity logic stay as they were. No dependency or permission was added.

`check:mesh` and `check:chat-moderation` freeze some backup, restore, and passkey files. Those files now allow a change only when the non-import body is identical to the base and the only import change is `Alert` moving to `ui/basicAlert`.

## Dialogs left native

These are owned by Android or the OS, not by app alert UI:

- Runtime permission prompts (`PermissionsAndroid`, camera permission, notification permission).
- Biometric and device-credential prompts (`LocalAuthentication` / `expo-local-authentication`).
- System share sheets (`Share.share`).
- System pickers, if the OS shows one.

`ToastAndroid` on Home is a toast, not a dialog. Existing in-app sheets and modals that already use Basic styling, such as the contact type picker, stay as they are.

## Checks

Regression checks cover showing every action including Cancel, dismiss as cancellation, blocking OK dialogs, payment dismiss without send, and the Android three-button limit. Plan CI plus a Metro Android export remain the automated proof. This environment has no emulator or device, so the addendum does not claim a phone test.
