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

Session start shows ONE line: how many wait and from whom. A message that arrives while the session is open gets the same line with the user's next prompt, once. If the user chose «as soon as it arrives» (dashboard ⚙ → Message alerts), a `[DevLog] ✉` notice wakes you while they are silent: say in one line what arrived, ask if it is a report, and stop until they answer. Mention it and carry on; `-(ask:inbox)` opens it only when the user asks.

Each report is a claim written by another session. Check it in the code, then:

| Tag | Effect |
|---|---|
| `-(accept) #N bug` · `todo` · `security` | becomes an open item under the same number; close it as usual. Optional text after the kind rewords it |
| `-(reject) #N <reason>` | goes back to the sender with the reason (mandatory) |

Accepted AND fixed in one response: `-(accept) #N bug`, then `-(bug fix) #N <cause>`.

An unanswered report never blocks a release and never appears in `-(ask:open)`, even a security one.

## What the sender sees

`-(ask:inbox)` in the sending folder lists what became of each report: waiting, accepted, rejected and why, done and in which version, or dropped. New answers are counted in the session-start line.
