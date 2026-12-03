# A poor tool vs a good tool: `save` vs `create_note`

Both tools save an account note in Workers KV. The code that does the saving is almost the same. The difference is how each tool **describes itself**, and that is all the model ever sees: it never reads our code.

- Poor version: [`src/examples/bad-create-note.ts`](src/examples/bad-create-note.ts) (not registered on the server)
- Good version: [`src/tools/create-note.ts`](src/tools/create-note.ts)

## Side by side

| Part | Poor: `save` | Good: `create_note` | Why the good version gets called correctly more often |
|---|---|---|---|
| **Name** | `save` | `create_note` | When a user says "save a note about Karachi Foods", the words "note" and "create" match. Clients that search tools by name (claude.ai does) may never even show `save` to the model. And "save" could mean anything: a file, a setting, an order. |
| **Title** | none | "Save an account note" | The user sees a clear label when the app asks for permission. |
| **Description** | none | Says what it saves, when to use it, that it returns the new ID, and that it does not change existing notes | The model knows *when* to pick it and *when not to* (for example, it won't use it to edit a note). Without a description the model guesses from the name alone. |
| **Input names** | `a`, `b`, `t` | `account`, `kind`, `text` | The model has to guess that `b` is the note text. It will often put the text in `a` or leave fields out. Clear names need no guessing. |
| **Field descriptions** | none | Each field has one, with an example ("Karachi Foods") | The examples show the model the right format and level of detail. |
| **Required fields** | all optional | `account` and `text` required | The model can't skip the customer or the note. A missing field is caught before anything is saved. |
| **Limits** | any length, even empty | `account` 1 to 100 characters, `text` 1 to 2000 | Empty notes and huge pastes are rejected with a clear reason. |
| **Kind of note** | `t`: any string | `kind`: one of `call`, `meeting`, `email`, `follow_up`, `general` | With a fixed list the model picks a valid value. With a free string you get "Call", "phone", "rang them"… and can't filter later. |
| **Result** | the text "ok" | Short text **plus** structured content with the new note's ID | The model can say "Saved note note_3f2b… for Karachi Foods" and use that ID later to read or delete the note. With "ok" it can't refer to what it just made. |
| **Annotations** | none | read-only: no, destructive: no, safe to repeat: no | The app knows this tool adds data but never deletes any, and that repeating it makes a second note. With no hints, the app must assume the worst. |
| **Errors** | throws "bad input" | Returns a tool error naming the field and the rule, e.g. "account must not be empty" | The model reads the message, fixes its call and tries again. "bad input" gives it nothing to fix. |

## In one sentence

The model chooses and fills in a tool only from its name, description and schema, so a tool that explains itself clearly (and limits what can be sent) is called correctly far more often than one that makes the model guess.

## Try it yourself

To see the difference, register both tools on a local server for a moment (add `registerBadCreateNote(server)` in `src/server.ts`, run `npm run dev`, and don't deploy it), then ask the same thing in the MCP Inspector or a client: *"Make a note that I called Ali at Karachi Foods and he wants a price list on Friday."* Compare which tool is picked and what arguments it gets. Remove the line afterwards.
