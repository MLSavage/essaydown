# Essay Down

A desktop Markdown editor for writing essays. You outline with questions, write under them, then rework the sentences and their order.

I like writing in Markdown, but Markdown editors treat an essay as one long page. [Essay](https://essay.app/) lets you rework it question by question and sentence by sentence, but it keeps your documents in its own cloud and doesn't use Markdown. I wanted both in one app, with my essays as plain files on my own computer.

**Status: in progress, not released.** The writing modes and export are built. Installers are next.

## How it works

| Mode        | What you do                                                                                         |
| ----------- | --------------------------------------------------------------------------------------------------- |
| **Outline** | Type the questions your essay has to answer, then drag them into order. Each one becomes a heading. |
| **Produce** | Write under each heading, with its question in view.                                                |
| **Rewrite** | See a paragraph sentence by sentence, write other versions of a sentence and pick the best one.     |
| **Reorder** | Drag sentences, paragraphs and whole sections into a better order.                                  |

You can switch to the raw Markdown at any time, and the file opens in any other Markdown editor. Your questions and alternate sentences are kept in a small companion file beside the essay. Delete it and the essay is untouched.

## How it's built

AI agents plan the tasks, write the code and review it. I decide what the app does, approve the plan and test the app by hand.

Work moves in phases. A phase reaches the main branch only after its automated tests pass and a separate AI review passes too. Across the five phases finished so far, 21 of 26 review rounds sent the work back.

Two examples:

- **The reviews caught what the tests missed.** In phase 2, every automated test passed on macOS, Linux and Windows. Two of the three AI reviewers still failed it, and five problems that could lose or damage someone's work had to be fixed. I approved the fix list, and the phase passed three rounds later. [Read one of those reviews](https://github.com/MLSavage/essaydown/blob/main/docs/reviews/phase-2-r0-sol.md).
- **Testing by hand caught one too.** While trying the editor, I noticed that a space at the end of a line was saved as `&#x20;`, stray code in what should be a clean file. It was fixed, and I checked the result in two other Markdown apps before the phase closed.

The full record is public, failed reviews included: see the [reviews](https://github.com/MLSavage/essaydown/tree/main/docs/reviews), the [product plan](https://github.com/MLSavage/essaydown/blob/main/docs/PRD.md) and the [decision log](https://github.com/MLSavage/essaydown/blob/main/docs/DECISIONS.md).

## Where it stands

- [x] Reading and saving Markdown
- [x] Formatted editor and raw Markdown view
- [x] Desktop app with a file tree, autosave and images
- [x] The four writing modes
- [x] Export to Word, PDF, HTML and EPUB
- [ ] Installers for macOS, Linux and Windows
- [ ] Optional AI coach that asks questions about your writing and never writes it for you

## Try the editor

There's no installer yet, but the editor runs in a browser. You need Node 22 or later and pnpm.

```sh
git clone https://github.com/MLSavage/essaydown.git
cd essaydown
pnpm install --ignore-scripts
pnpm --filter @essaydown/desktop dev
```

`--ignore-scripts` skips a large download of export tools that this page doesn't use. Then open `/dev/editor` at the address it prints. The left side is the formatted editor and the right side shows the Markdown it produces. This is a test page, not the finished app.

Built with Tauri 2, Rust, TypeScript, React, ProseMirror and CodeMirror.

Essay Down is a personal project and isn't affiliated with Essay. Made by [Michael Savage](https://www.linkedin.com/in/savagemichael).
