# Reports, removals and bans

For the staff who answer reports. Apple and Google both ask for an answer
**within 24 hours**, so somebody must look every day, also on weekends.

People can report a user, a message, a status, a comment, a group or a reel.
The first report about something sends the alert `CONTENT_REPORTED` to
`OPS_ALERT_WEBHOOK_URL`. More reports about the same thing join the first one.

## Before you start

There is no web page for this. Use a terminal on a computer whose address
Nginx allows (see `deploy/nginx.conf.example`). `read -s` keeps the key out of
the history of the terminal.

```bash
API=https://api.ciro.app
read -rs KEY    # paste ADMIN_API_KEY and press Enter
```

## 1. Read the open reports

```bash
curl -s -H "x-admin-key: $KEY" "$API/admin/reports"
```

The oldest report comes first, 20 at a time. When `nextCursor` is not `null`,
add `?cursor=<nextCursor>` to read the next ones. `?status=closed` shows the
closed ones.

| Field        | Meaning                                                               |
| ------------ | --------------------------------------------------------------------- |
| `id`         | The number of the report. You need it below.                          |
| `targetType` | What it is: `user`, `message`, `status`, `comment`, `group` or `reel` |
| `author`     | The person who made it. A group has none.                             |
| `text`       | What it said when it was reported                                     |
| `link`       | The video of a reel. Open it with `$API` in front.                    |
| `file`       | A copy of any other picture or file                                   |
| `reports`    | Who reported it, and why                                              |

To save the copy of a file:

```bash
curl -OJ -H "x-admin-key: $KEY" "$API/admin/reports/<id>/file"
```

## 2. Decide

```bash
curl -s -X POST -H "x-admin-key: $KEY" -H 'content-type: application/json' \
  -d '{"decision": "remove", "note": "Nudity"}' \
  "$API/admin/reports/<id>/decision"
```

| Decision  | What happens                                                                                                                                |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `dismiss` | Nothing is wrong. A reel that was hidden after many reports is shown again.                                                                 |
| `remove`  | The content is deleted for everybody. For a `user`: their name, picture and text. For a `group`: the group with all its messages and files. |
| `ban`     | The same as `remove`, and the author is banned. Not possible for a group.                                                                   |

`remove` and `ban` cannot be undone for the content. The note is only for
staff. Every decision also deletes the copy of the file. The report itself is
deleted after 180 days.

## 3. Ban somebody, or end a ban

```bash
curl -s -X PUT -H "x-admin-key: $KEY" -H 'content-type: application/json' \
  -d '{"reason": "Sells drugs"}' "$API/admin/users/<user id>/ban"

curl -s -X DELETE -H "x-admin-key: $KEY" "$API/admin/users/<user id>/ban"
```

A banned person is signed out on every device and cannot sign in with this
phone number. Nobody sees their reels, comments, statuses or profile, and
nobody can write to them or call them. Their old messages stay in the chats.
When the ban ends, everything comes back.

A banned person who asks you to delete their account cannot do it in the app.
End the ban, ask them to delete the account there, and check that they did.

## Sexual content with children

1. Ban the person first (step 3). This hides their content at once, and the
   report keeps its copy.
2. Tell the authority. **Not decided yet: ask the lawyer which authority to
   inform, and write the contact here before the release.**
3. Then close the report with `remove`. Do not send the file to anybody else,
   and delete it from your computer.
