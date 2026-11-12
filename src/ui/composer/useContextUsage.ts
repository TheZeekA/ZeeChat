// Live context-window usage for the composer meter. Estimates are recomputed when the history or the
// (debounced) draft changes; on llama.cpp the history is tokenized exactly once the chat is idle
// (cached per message, so normally only the newest messages cost a request).

import { useEffect, useMemo, useState } from "react";
import { contextBudget, expectedKnowledgeTokens, measureContext, overflowPolicyFor, type ContextUsage } from "../../engine/context";
import { secrets } from "../../engine/ipc";
import { contextLimitFor, requestParams } from "../../engine/params";
import { buildSystemPrompt, stableToolDefinitions } from "../../engine/prompt";
import { DEFAULT_RETRIEVAL_TOKENS, RETRIEVAL_SHARE } from "../../engine/rag";
import { canTokenize, exactCounter, primeTokenCounts } from "../../engine/tokenize";
import { enabledTools } from "../../engine/tools/registry";
import type { OverflowPolicy, Part } from "../../engine/types";
import { useChat } from "../../stores/chat";
import { useConversations } from "../../stores/conversations";
import { useKnowledge } from "../../stores/knowledge";
import { secretKeyFor, useProviders } from "../../stores/providers";
import { useSettings } from "../../stores/settings";
import { useCurrentModel } from "../layout/ModelPicker";

const DRAFT_DEBOUNCE_MS = 300;

export interface ContextMeterData {
  /** Undefined when the window size is unknown (hosted model without a reported limit). */
  usage?: ContextUsage;
  /** Tokens in use (shown even without a limit). */
  tokens: number;
  policy: OverflowPolicy;
}

export function useContextUsage(text: string, attachments: Part[]): ContextMeterData | undefined {
  const messages = useChat((s) => s.messages);
  const streaming = useChat((s) => s.streaming);
  const activeId = useChat((s) => s.activeId);
  const chatDraft = useChat((s) => s.draft);
  const conv = useConversations((s) => (activeId ? s.items.find((c) => c.id === activeId) : undefined));
  const current = useCurrentModel();
  const provider = useProviders((s) => (current ? s.providers.find((p) => p.id === current.providerId) : undefined));
  const settings = useSettings((s) => s.settings);
  const modelId = current?.model.id;
  const hasKnowledge = useKnowledge((s) => s.chatKbIds.length > 0);

  // Frozen while a reply streams: re-measuring the whole history on every token is wasted work.
  const [history, setHistory] = useState(messages);
  useEffect(() => {
    if (!streaming) setHistory(messages);
  }, [messages, streaming]);

  const [draftText, setDraftText] = useState(text);
  useEffect(() => {
    if (!text) {
      setDraftText("");
      return;
    }
    const t = setTimeout(() => setDraftText(text), DRAFT_DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [text]);

  // Exact counts (llama.cpp): bump `exactRev` once the cache holds the current history.
  const [exactRev, setExactRev] = useState(0);
  const providerId = provider?.id;
  useEffect(() => {
    if (providerId) useProviders.getState().ensureFlavor(providerId);
  }, [providerId]);
  useEffect(() => {
    if (!provider || !modelId || !history.length || !canTokenize(provider, modelId)) return;
    const ac = new AbortController();
    void (async () => {
      const apiKey = provider.hasApiKey ? ((await secrets.get(secretKeyFor(provider.id)).catch(() => null)) ?? undefined) : undefined;
      await primeTokenCounts(provider, apiKey, modelId, history, ac.signal);
      if (!ac.signal.aborted) setExactRev((n) => n + 1);
    })().catch(() => {});
    return () => ac.abort();
  }, [provider, modelId, history]);

  return useMemo(() => {
    if (!provider || !current || !modelId) return undefined;
    const source = conv ?? { systemPrompt: chatDraft.systemPrompt, params: chatDraft.params };
    const params = requestParams(provider, modelId, settings, source);
    const limit = contextLimitFor(provider, modelId, settings, source);
    const tools = current.model.tools !== false ? stableToolDefinitions(enabledTools(settings, source.params?.tools, { inProject: !!conv?.projectId }).map((t) => t.definition)) : [];
    const knowledge = !hasKnowledge
      ? 0
      : limit
        ? expectedKnowledgeTokens(history, contextBudget(limit, params.maxTokens), RETRIEVAL_SHARE)
        : DEFAULT_RETRIEVAL_TOKENS;
    const usage = measureContext({
      numCtx: limit ?? 0,
      maxTokens: params.maxTokens,
      system: buildSystemPrompt(settings, source, tools.length > 0),
      tools,
      history,
      modelId,
      draftText,
      draftParts: attachments,
      exact: exactRev > 0 && canTokenize(provider, modelId) ? exactCounter(provider, modelId) : undefined,
      knowledge,
    });
    return { usage: limit ? usage : undefined, tokens: usage.used, policy: overflowPolicyFor(source, settings) };
  }, [provider, current, modelId, conv, chatDraft, settings, history, draftText, attachments, exactRev, hasKnowledge]);
}
