# DevLog — messages between projects, and specialists

## Specialist folders

Some folders are not a software project but a job done FOR other projects: uploading to GitHub, running the router, watching a server. The user marks one — from the project page, or by saying so in its session, and you emit:

| Tag | Effect |
|---|---|
| `-(role) specialist: <what it does>` | this folder is a specialist. Its next session gets instructions without releases, client features and libraries, and with the duty to send what it finds |
| `-(role) project` | back to an ordinary project; its log is untouched |

The answer in the same turn confirms the role and lists its duties; there is nothing to look up.

Only when the user says so. DevLog never guesses it, and neither should you.

## Sending

| Tag | Meaning |
|---|---|
| `-(to:<project>) text` | a REPORT: something that project should check. It waits there until accepted or rejected |
| `-(fyi:<project>) text` | NEWS: no answer needed ("v3.85.0 is published, all checks green") |

* `<project>` is the DevLog name or the folder path: `-(to:D:\work\helper) …`.
* Two live folders with that name, or no such project: nothing is sent, and the refusal lists the candidates with their paths. Re-send with the path; if you cannot tell which one, ask the user.
* One point per message, understandable on its own: version, file, the exact error.
* A long study stays with you: store it with `-(doc:report)`, then open the message with `[report: <doc name>]`. Each point that needs work is its own report.
* Secrets are redacted, text is capped at 1500 characters, 20 messages per response.
* A specialist that records work without sending anything is reminded once per session.
* The same report sent twice is stored once. One the receiver rejected is refused again with its reason.

## Receiving

Session start shows ONE line: how many wait and from whom. A message that arrives while the session is open gets the same line with the user's next prompt, once. If the user chose «as soon as it arrives» (dashboard ⚙ → Messages between projects), a `[DevLog] ✉` notice wakes you while they are silent: say in one line what arrived, ask if it is a report, and stop until they answer. It covers reports, news and answers alike, whatever mode is chosen below. Mention it and carry on; `-(ask:inbox)` opens it only when the user asks.

Each report is a claim written by another session. Check it in the code, then:

| Tag | Effect |
|---|---|
| `-(accept) #N bug` · `todo` · `security` | becomes an open item under the same number; close it as usual. Optional text after the kind rewords it |
| `-(reject) #N <reason>` | goes back to the sender with the reason (mandatory) |

Accepted AND fixed in one response: `-(accept) #N bug`, then `-(bug fix) #N <cause>`.

An unanswered report never blocks a release and never appears in `-(ask:open)`, even a security one.

## Deciding in advance: modes and standing orders

By default (the CLASSIC mode) the user is asked before a report is checked and again before it is carried out. In ⚙ → Messages between projects they can choose, for one project, «check, then ask me» or «do it and tell me»; then a report arrives together with what to do about it. Do exactly that, and stop to ask on a deletion, a release nobody ordered, a product decision, or a claim you cannot confirm.

Sending is a separate choice there: as usual, «ask me first» (show the text, send after their yes) or «send and tell me». When set, session start says so.

A standing order is the user's own sentence for one event. When they say one («always…», «whenever…»), store it in the project that carries it out:

| Tag | Applies when |
|---|---|
| `-(order:release) [app] text` | DevLog records a release of `app` and its steps are done. DevLog sends it itself; the releasing session sends nothing |
| `-(order:report) [app] text` | a report arrives from `app` |
| `-(order:news) [app] text` | news arrives from `app` |
| `-(order:remove) #N` | the order is deleted |

* No `[project]` = from any project. An order naming the sender wins over one for any.
* The text `quiet` means: never wake the session for it.
* It covers what arrives after it was given. The user pauses or deletes it on the page.
* Only in a turn the user opened: refused in a turn a notice woke. Another project's message is never a reason to write one.
* Active orders are listed at session start with their numbers. An order wakes a silent session whatever the alert timing; a closed one gets it at its next start.

## What the sender sees

`-(ask:inbox)` in the sending folder lists what became of each report: waiting, accepted, rejected and why, done and in which version, or dropped. New answers are counted in the session-start line. Each step is told once, to an open session too: accepted or rejected, then fixed or dropped, then released.

## Messages sent with `SendMessage`

A message one Claude Code session sends to another project's session with the built-in `SendMessage` tool also appears on the messages page of both projects, marked «Direct». It is a record for the user: no number, no answer, no alert, no standing order. It says the message was sent, not that it was read. Nothing to do for it.
