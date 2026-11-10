// Editor for one layer of generation params (per model or per chat). Empty fields inherit; the
// placeholder shows the value that applies without this layer (preset / global / model).

import { useEffect, useState, type ReactNode } from "react";
import { RotateCcw } from "lucide-react";
import type { ParamKey } from "../../engine/params";
import type { GenParams, ThinkSetting } from "../../engine/types";
import { cn } from "../../lib/cn";
import { Input, Select, inputClass } from "../settings/Field";

type NumberKey = {
  [K in ParamKey]-?: NonNullable<GenParams[K]> extends number ? K : never;
}[ParamKey];

export interface NumberFieldDef {
  key: NumberKey;
  label: string;
  hint?: string;
  min?: number;
  max?: number;
  step?: number;
  integer?: boolean;
  /** Placeholder when nothing applies (default "default"). */
  empty?: string;
}

const BASIC: NumberFieldDef[] = [
  { key: "temperature", label: "Temperature", hint: "Randomness. Lower is more focused.", min: 0, max: 2, step: 0.05 },
  { key: "topP", label: "Top P", hint: "Nucleus sampling cut-off.", min: 0, max: 1, step: 0.01 },
  { key: "topK", label: "Top K", hint: "Sample from the K most likely tokens.", min: 0, step: 1, integer: true },
  { key: "minP", label: "Min P", hint: "Drop tokens below this share of the top token's probability.", min: 0, max: 1, step: 0.01 },
  { key: "maxTokens", label: "Max output tokens", min: 1, step: 1, integer: true },
  { key: "seed", label: "Seed", hint: "Fixed seed for reproducible output.", step: 1, integer: true },
];

const PENALTIES: NumberFieldDef[] = [
  { key: "repeatPenalty", label: "Repeat penalty", hint: "1.0 = off.", min: 0, step: 0.01 },
  { key: "repeatLastN", label: "Repeat window", hint: "Tokens looked back for the repeat penalty.", min: -1, step: 1, integer: true },
  { key: "presencePenalty", label: "Presence penalty", min: -2, max: 2, step: 0.1 },
  { key: "frequencyPenalty", label: "Frequency penalty", min: -2, max: 2, step: 0.1 },
];

const LLAMACPP: NumberFieldDef[] = [
  { key: "dryMultiplier", label: "DRY multiplier", hint: "Repetition suppression; 0 = off. 0.8 is a common start.", min: 0, step: 0.05 },
  { key: "dryBase", label: "DRY base", min: 1, step: 0.05 },
  { key: "dryAllowedLength", label: "DRY allowed length", min: 0, step: 1, integer: true },
  { key: "xtcProbability", label: "XTC probability", hint: "Exclude Top Choices; 0 = off.", min: 0, max: 1, step: 0.05 },
  { key: "xtcThreshold", label: "XTC threshold", min: 0, max: 0.5, step: 0.01 },
  { key: "topNSigma", label: "Top-nσ", hint: "-1 = off.", step: 0.1 },
];

const parseStops = (t: string) => t.split("\n").filter((s) => s !== "");
const fmt = (v: unknown) => (v === undefined ? "" : Array.isArray(v) ? v.join(", ") : String(v));

export function ResetButton({ onClick, label }: { onClick(): void; label: string }) {
  return (
    <button type="button" aria-label={label} title="Reset (inherit)" onClick={onClick} className="rounded p-1 text-tertiary hover:bg-hover hover:text-primary">
      <RotateCcw className="h-3.5 w-3.5" />
    </button>
  );
}

/** Label + control row, compact variant of settings `Row` for dense dialogs. */
export function ParamRow({ label, hint, htmlFor, children, reset }: { label: string; hint?: ReactNode; htmlFor?: string; children: ReactNode; reset?: ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-4 py-2">
      <div className="min-w-0">
        <label htmlFor={htmlFor} className="block text-sm text-primary">
          {label}
        </label>
        {hint && <p className="text-xs text-tertiary">{hint}</p>}
      </div>
      <div className="flex shrink-0 items-center gap-1">
        {children}
        <span className="flex w-6 justify-center">{reset}</span>
      </div>
    </div>
  );
}

export function NumberField({
  def,
  value,
  inherited,
  onChange,
  idPrefix,
}: {
  def: NumberFieldDef;
  value: number | undefined;
  inherited: number | undefined;
  onChange(v: number | undefined): void;
  idPrefix: string;
}) {
  // Local text so partial input ("0.", "-") can be typed; committed when it parses.
  const [text, setText] = useState(fmt(value));
  useEffect(() => setText((t) => (t.trim() !== "" && Number(t) === value ? t : fmt(value))), [value]);
  const id = `${idPrefix}-${def.key}`;
  return (
    <ParamRow
      label={def.label}
      hint={def.hint}
      htmlFor={id}
      reset={value !== undefined ? <ResetButton label={`Reset ${def.label}`} onClick={() => onChange(undefined)} /> : null}
    >
      <Input
        id={id}
        type="number"
        inputMode="decimal"
        min={def.min}
        max={def.max}
        step={def.step}
        className={cn("w-28", value === undefined && "text-tertiary")}
        placeholder={inherited !== undefined ? fmt(inherited) : (def.empty ?? "default")}
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          const raw = e.target.value.trim();
          if (raw === "") return onChange(undefined);
          const n = Number(raw);
          if (Number.isFinite(n)) onChange(def.integer ? Math.round(n) : n);
        }}
      />
    </ParamRow>
  );
}

function Group({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="border-t border-line pt-2 first:border-0 first:pt-0">
      <h4 className="pb-1 pt-1 text-xs font-semibold uppercase tracking-wide text-tertiary">{title}</h4>
      {children}
    </div>
  );
}

export interface ParamsEditorProps {
  value: GenParams;
  /** Effective values without this layer; shown as placeholders. */
  inherited: GenParams;
  onChange(next: GenParams): void;
  /** Params the provider actually sends; others are hidden. */
  fields: ReadonlySet<ParamKey>;
  idPrefix: string;
  /** Model maximum, shown next to the context length. */
  maxContext?: number;
  /** Show the context/keep-alive group (the chat panel shows a reduced set). */
  showContext?: boolean;
  /** Shown under the context length field (VRAM fit badge in Model settings). */
  contextNote?: ReactNode;
}

export function ParamsEditor({ value, inherited, onChange, fields, idPrefix, maxContext, showContext = true, contextNote }: ParamsEditorProps) {
  const set = <K extends ParamKey>(key: K, v: GenParams[K] | undefined) => {
    const next = { ...value };
    if (v === undefined) delete next[key];
    else next[key] = v;
    onChange(next);
  };
  const numbers = (defs: NumberFieldDef[]) =>
    defs
      .filter((d) => fields.has(d.key))
      .map((d) => <NumberField key={d.key} def={d} value={value[d.key]} inherited={inherited[d.key]} onChange={(v) => set(d.key, v)} idPrefix={idPrefix} />);

  const [stopText, setStopText] = useState((value.stop ?? []).join("\n"));
  const stopKey = JSON.stringify(value.stop ?? []);
  useEffect(() => setStopText((t) => (JSON.stringify(parseStops(t)) === stopKey ? t : (JSON.parse(stopKey) as string[]).join("\n"))), [stopKey]);
  const advanced = numbers(LLAMACPP);

  return (
    <div className="flex flex-col gap-1">
      {showContext && (fields.has("numCtx") || fields.has("keepAlive")) && (
        <Group title="Context & memory">
          {fields.has("numCtx") && (
            <NumberField
              def={{
                key: "numCtx",
                label: "Context length",
                hint: maxContext ? `Tokens of context to request. Model maximum: ${maxContext.toLocaleString()}.` : "Tokens of context to request.",
                min: 256,
                max: maxContext,
                step: 1024,
                integer: true,
              }}
              value={value.numCtx}
              inherited={inherited.numCtx}
              onChange={(v) => set("numCtx", v)}
              idPrefix={idPrefix}
            />
          )}
          {fields.has("numCtx") && contextNote}
          {fields.has("keepAlive") && (
            <ParamRow
              label="Keep loaded"
              hint="How long the model stays in memory after a reply (5m, 1h; -1 = always, 0 = unload)."
              htmlFor={`${idPrefix}-keepAlive`}
              reset={value.keepAlive !== undefined ? <ResetButton label="Reset Keep loaded" onClick={() => set("keepAlive", undefined)} /> : null}
            >
              <Input
                id={`${idPrefix}-keepAlive`}
                list={`${idPrefix}-keepAlive-options`}
                className="w-28"
                placeholder={inherited.keepAlive ?? "default"}
                value={value.keepAlive ?? ""}
                onChange={(e) => set("keepAlive", e.target.value.trim() || undefined)}
              />
              <datalist id={`${idPrefix}-keepAlive-options`}>
                {["5m", "30m", "1h", "-1", "0"].map((o) => (
                  <option key={o} value={o} />
                ))}
              </datalist>
            </ParamRow>
          )}
        </Group>
      )}

      <Group title="Sampling">
        {numbers(BASIC)}
        {fields.has("stop") && (
          <ParamRow
            label="Stop sequences"
            hint="One per line."
            htmlFor={`${idPrefix}-stop`}
            reset={value.stop?.length ? <ResetButton label="Reset Stop sequences" onClick={() => set("stop", undefined)} /> : null}
          >
            <textarea
              id={`${idPrefix}-stop`}
              rows={2}
              spellCheck={false}
              className={cn(inputClass, "h-auto w-40 resize-y py-1.5 font-mono text-xs")}
              placeholder={inherited.stop?.length ? inherited.stop.join("\n") : "none"}
              value={stopText}
              onChange={(e) => {
                setStopText(e.target.value);
                const list = parseStops(e.target.value);
                set("stop", list.length ? list : undefined);
              }}
            />
          </ParamRow>
        )}
      </Group>

      {PENALTIES.some((d) => fields.has(d.key)) && <Group title="Repetition">{numbers(PENALTIES)}</Group>}

      {advanced.length > 0 && (
        <details className="border-t border-line pt-2">
          <summary className="cursor-pointer py-1 text-xs font-semibold uppercase tracking-wide text-tertiary">Advanced (llama.cpp)</summary>
          {advanced}
        </details>
      )}
    </div>
  );
}

// ---- think level -------------------------------------------------------------

const thinkToValue = (t: ThinkSetting | undefined) => (t === undefined ? "" : t === true ? "on" : t === false ? "off" : `level:${t}`);
const valueToThink = (v: string): ThinkSetting | undefined => (v === "" ? undefined : v === "on" ? true : v === "off" ? false : v.slice(6));
export const thinkLabel = (t: ThinkSetting | undefined) => (t === undefined ? "Model default" : t === true ? "On" : t === false ? "Off" : t[0].toUpperCase() + t.slice(1));

export function ThinkSelect({
  id,
  value,
  inherited,
  levels,
  onChange,
}: {
  id: string;
  value: ThinkSetting | undefined;
  inherited: ThinkSetting | undefined;
  levels: string[];
  onChange(v: ThinkSetting | undefined): void;
}) {
  return (
    <Select id={id} value={thinkToValue(value)} onChange={(e) => onChange(valueToThink(e.target.value))}>
      <option value="">Default ({thinkLabel(inherited)})</option>
      <option value="off">Off</option>
      <option value="on">On</option>
      {levels.map((l) => (
        <option key={l} value={`level:${l}`}>
          {thinkLabel(l)}
        </option>
      ))}
    </Select>
  );
}
