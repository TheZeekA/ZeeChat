// "What are Notebooks?" help: a button in the notebook header that opens a guide to the feature.

import { useState, type ReactNode } from "react";
import { CircleHelp } from "lucide-react";
import { Button } from "../common/Button";
import { Modal } from "../common/Modal";
import { Tooltip } from "../common/Tooltip";

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-1.5">
      <h3 className="text-sm font-semibold text-primary">{title}</h3>
      {children}
    </section>
  );
}

const Key = ({ children }: { children: ReactNode }) => (
  <kbd className="rounded border border-line bg-hover px-1 py-px font-mono text-[11px] text-primary">{children}</kbd>
);

/** Example few-shot prompt shown in the guide. */
const FEW_SHOT = `English: Good morning
French: Bonjour

English: Thank you very much
French: Merci beaucoup

English: Where is the station?
French:`;

export function NotebookHelpContent() {
  return (
    <div className="flex flex-col gap-4 px-5 py-4 text-sm leading-relaxed text-secondary">
      <p>
        A notebook is a plain-text page that the model <strong className="text-primary">continues from your cursor</strong>. There are no chat
        bubbles, no roles and no hidden "You are a helpful assistant" wrapping: the text before the cursor is sent exactly as written, and
        whatever the model writes next is inserted where the cursor is.
      </p>

      <Section title="How it differs from a chat">
        <ul className="list-disc space-y-1 pl-5">
          <li>
            <strong className="text-primary">Chat</strong> wraps your messages in the model's chat template and the model answers as an
            assistant.
          </li>
          <li>
            <strong className="text-primary">Notebook</strong> sends raw text with no template (raw completion), so the model simply predicts
            what comes next, like autocomplete for whole paragraphs.
          </li>
        </ul>
      </Section>

      <Section title="What it's good for">
        <ul className="list-disc space-y-1 pl-5">
          <li>
            <strong className="text-primary">Base models.</strong> Models that weren't trained for chat only know how to continue text; this is
            the right way to use them.
          </li>
          <li>
            <strong className="text-primary">Writing.</strong> Start a story, article, email or script, let the model write the next part, edit
            anything, and carry on.
          </li>
          <li>
            <strong className="text-primary">Few-shot prompts.</strong> Write a few examples of a pattern, start the next one, and the model
            fills it in.
          </li>
          <li>
            <strong className="text-primary">Seeing how a model really behaves</strong> with a prompt, with no chat template in the way.
          </li>
          <li>
            <strong className="text-primary">Filling in the middle.</strong> Put the cursor anywhere, not just at the end; the model continues
            from the text before it.
          </li>
        </ul>
      </Section>

      <Section title="How to use it">
        <ol className="list-decimal space-y-1 pl-5">
          <li>Pick a model in the model menu (Ollama, llama.cpp, llama-swap, LM Studio or another OpenAI-compatible server).</li>
          <li>Type or paste some text.</li>
          <li>
            Put the cursor where the model should continue and press <Key>Ctrl</Key> + <Key>Enter</Key> or click <strong>Generate</strong>.
          </li>
          <li>
            Don't like it? Press <Key>Ctrl</Key> + <Key>Z</Key> (or the undo button) to remove the last generation, then generate again.
          </li>
          <li>Edit freely and repeat. Notebooks save automatically.</li>
        </ol>
      </Section>

      <Section title="Example: a few-shot prompt">
        <pre className="selectable rounded-lg bg-code p-2.5 font-mono text-xs text-primary">{FEW_SHOT}</pre>
        <p>
          With the cursor after the last <code>French:</code>, generate and the model writes the translation. Add <code>English:</code> as a
          stop sequence in the generation settings (one per line) so it stops before inventing another example.
        </p>
      </Section>

      <Section title="Controls">
        <ul className="list-disc space-y-1 pl-5">
          <li>
            <Key>Ctrl</Key> + <Key>Enter</Key>: generate from the cursor. <Key>Esc</Key> or <strong>Stop</strong>: stop generating.
          </li>
          <li>
            <Key>Ctrl</Key> + <Key>Z</Key>: undo the last generation (until you type again).
          </li>
          <li>
            <strong className="text-primary">Generation settings</strong> (sliders button): max tokens (512 by default), temperature, top-p,
            top-k, min-p, repetition penalty, seed and stop sequences. These apply to this notebook only.
          </li>
          <li>The footer shows how many tokens were generated and the speed.</li>
          <li>Rename a notebook by clicking its title; create and delete notebooks in the sidebar.</li>
        </ul>
      </Section>

      <Section title="Tips">
        <ul className="list-disc space-y-1 pl-5">
          <li>
            Chat (instruct) models work too, but they don't see a chat template here, so they behave like a base model. To talk to them as
            an assistant, use a chat.
          </li>
          <li>Use stop sequences to end generation at a natural point, e.g. the next speaker's name (like <code>Alice:</code>) or a marker such as <code>###</code>.</li>
          <li>Lower temperature for predictable text; raise it for more varied, creative writing.</li>
          <li>
            Gemini and Claude can't be used: their APIs only offer chat, not raw completion.
          </li>
        </ul>
      </Section>
    </div>
  );
}

/** Help button: an icon in the notebook header (left of the model picker), or a text link on the empty page. */
export function NotebookHelpButton({ asLink }: { asLink?: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      {asLink ? (
        <button type="button" className="flex items-center gap-1 text-sm text-link" onClick={() => setOpen(true)}>
          <CircleHelp className="h-4 w-4" /> How notebooks work
        </button>
      ) : (
        <Tooltip label="What are notebooks?" side="bottom">
          <Button variant="icon" aria-label="What are notebooks?" onClick={() => setOpen(true)}>
            <CircleHelp className="h-4.5 w-4.5" />
          </Button>
        </Tooltip>
      )}
      <Modal open={open} onClose={() => setOpen(false)} title="What are notebooks?" className="max-w-xl">
        <NotebookHelpContent />
      </Modal>
    </>
  );
}
