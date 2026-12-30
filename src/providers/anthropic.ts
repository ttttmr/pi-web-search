import type { ExtensionContext, AgentToolUpdateCallback } from "@earendil-works/pi-coding-agent";
import type { Api, Model } from "@earendil-works/pi-ai";
import { getAuth, getProviderSessionHeaders, mergeRequestHeaders } from "./auth.ts";
import { readSseEvents } from "./sse.ts";
import {
    applyTextCitations,
    deriveSources,
    mergeSearchResultMetadata,
    normalizeCitedSources,
    pushNativeSearchEvent,
    pushUniqueSearchResult,
    sanitizeSearchResults,
    titleFromUrl,
} from "./results.ts";
import type { NativeSearchCallDetail, SearchResultDetail, StreamResult } from "./types.ts";

export const ANTHROPIC_SEARCH_TOOL = {
    type: "web_search_20260209",
    name: "web_search",
    max_uses: 10,
    // Keep direct search compatible with models without programmatic tool calling.
    allowed_callers: ["direct"],
};

// Server-side page reading. Same caller restriction as search, for models
// without programmatic tool calling (e.g. Haiku).
export const ANTHROPIC_FETCH_TOOL = {
    type: "web_fetch_20260209",
    name: "web_fetch",
    max_uses: 20,
    allowed_callers: ["direct"],
};

export interface AnthropicToolOptions {
    /** Let the model search the web (default true). */
    search?: boolean;
    /** Let the model read pages with web_fetch (default false). */
    fetch?: boolean;
}

const CLAUDE_CODE_SYSTEM_PROMPT = "You are Claude Code, Anthropic's official CLI for Claude.";

function resolveAnthropicMessagesUrl(baseUrl: string): string {
    const base = baseUrl.replace(/\/+$/, "");
    return base.endsWith("/v1") ? `${base}/messages` : `${base}/v1/messages`;
}

// Provider identity for `source` tags and `providerKind`. Widening this union is
// how another Messages-protocol provider joins without inheriting "anthropic".
type MessagesProviderKind = "anthropic";

export async function callAnthropicStream(
    ctx: ExtensionContext,
    model: Model<Api>,
    prompt: string,
    onUpdate?: AgentToolUpdateCallback,
    signal?: AbortSignal,
    options: AnthropicToolOptions = {}
): Promise<StreamResult> {
    const providerName = "Anthropic";
    const tools = [
        ...(options.search ?? true ? [ANTHROPIC_SEARCH_TOOL] : []),
        ...(options.fetch ? [ANTHROPIC_FETCH_TOOL] : []),
    ];
    const auth = await getAuth(ctx, model);
    if (!auth.ok) {
        throw new Error(auth.error || "Failed to get API key and headers");
    }

    const isOAuth = !!auth.apiKey && auth.apiKey.includes("sk-ant-oat");
    const headers = mergeRequestHeaders({
        "Content-Type": "application/json",
        "Accept": "text/event-stream",
        "anthropic-version": "2023-06-01",
    }, getProviderSessionHeaders(model, ctx), model.headers, auth.headers);

    if (auth.apiKey) {
        if (isOAuth) {
            if (!headers.Authorization && !headers.authorization) headers.Authorization = `Bearer ${auth.apiKey}`;
            headers["anthropic-beta"] = headers["anthropic-beta"]
                ? `${headers["anthropic-beta"]},claude-code-20250219,oauth-2025-04-20`
                : "claude-code-20250219,oauth-2025-04-20";
            // Anthropic rejects OAuth requests from anything older than 2.1.280 (the version pi-ai 1.2.0 sends).
            headers["user-agent"] = headers["user-agent"] || "claude-cli/2.1.280";
            headers["x-app"] = headers["x-app"] || "cli";
        } else if (!headers["x-api-key"] && !headers["X-Api-Key"]) {
            headers["x-api-key"] = auth.apiKey;
        }
    }

    const maxTokens = Math.min(Math.max(1024, Math.floor(model.maxTokens / 3) || 4096), 8192);
    const requestBody = {
        model: model.id,
        max_tokens: maxTokens,
        // Anthropic rejects oauth-2025-04-20 requests that omit the Claude Code
        // system prompt, reporting it as an opaque 429 rate_limit_error.
        ...(isOAuth ? { system: [{ type: "text", text: CLAUDE_CODE_SYSTEM_PROMPT }] } : {}),
        messages: [{ role: "user", content: prompt }],
        tools,
        stream: true,
    };

    const response = await fetch(resolveAnthropicMessagesUrl(auth.baseUrl || model.baseUrl), {
        method: "POST",
        headers,
        body: JSON.stringify(requestBody),
        signal
    });

    if (!response.ok) {
        throw new Error(`${providerName} API error (${response.status}): ${await response.text()}`);
    }

    const stream = createAnthropicSearchStream(onUpdate);
    await readSseEvents(response, signal, ({ data }) => stream.onEvent(data));
    return stream.result();
}

export function createAnthropicSearchStream(onUpdate?: AgentToolUpdateCallback) {
    const kind: MessagesProviderKind = "anthropic";
    const providerName = "Anthropic";
    let accumulatedText = "";
    const citations: Array<{ citedText?: string; title: string; url: string }> = [];
    const nativeSearchEvents: string[] = [];
    const nativeSearchCalls: NativeSearchCallDetail[] = [];
    const searchResults: SearchResultDetail[] = [];
    // Same shape as Gemini's urlContextMetadata, so formatUrlContextResult can
    // list retrieved and failed URLs for every provider.
    const urlMetadata: Array<{ retrievedUrl: string; urlRetrievalStatus: string }> = [];

    const collectFetch = (block: any) => {
        const call = nativeSearchCalls.find((item) => item.id === block.tool_use_id);
        const content = block.content;
        if (content?.type === "web_fetch_result" && content.url) {
            if (call) call.status = "completed";
            const doc = content.content;
            const title = doc?.title || titleFromUrl(content.url);
            urlMetadata.push({ retrievedUrl: content.url, urlRetrievalStatus: "URL_RETRIEVAL_STATUS_SUCCESS" });
            pushUniqueSearchResult(searchResults, {
                title,
                url: content.url,
                source: `${kind}.web_fetch_tool_result`,
                type: "fetched_page",
                raw: { toolUseId: block.tool_use_id, url: content.url, retrievedAt: content.retrieved_at, title },
            });
            return;
        }
        // web_fetch_tool_result_error / web_fetch_tool_error: the URL comes from the matching call.
        const url = call?.urls?.[0];
        if (call) call.status = "failed";
        if (url) urlMetadata.push({ retrievedUrl: url, urlRetrievalStatus: content?.error_code || "FETCH_FAILED" });
    };

    const collectSource = (source: any, toolUseId?: string) => {
        if (!source?.url) return;
        const title = source.title || titleFromUrl(source.url);
        citations.push({ title, url: source.url });
        pushUniqueSearchResult(searchResults, {
            title,
            url: source.url,
            pageAge: source.page_age ?? source.pageAge,
            source: `${kind}.web_search_tool_result`,
            type: source.type || "web_search_result",
            raw: { toolUseId, ...source },
        });
    };

    const onEvent = (event: any) => {
        if (event.type === "content_block_start") {
            const block = event.content_block;
            if (block?.type === "text" && block.text) {
                accumulatedText += block.text;
                onUpdate?.({ content: [{ type: "text", text: accumulatedText }], details: { streaming: true } });
            } else if (block?.type === "server_tool_use" && block.name === "web_search") {
                pushNativeSearchEvent(nativeSearchEvents, `${kind}.content_block_start.server_tool_use.web_search`);
                nativeSearchCalls.push({
                    id: block.id,
                    provider: kind,
                    status: "in_progress",
                    actionType: block.name,
                    queries: typeof block.input?.query === "string" ? [block.input.query] : undefined,
                    raw: block,
                });
                onUpdate?.({
                    content: [{ type: "text", text: accumulatedText || `Searching the web with ${providerName}...` }],
                    details: { streaming: true, searching: true }
                });
            } else if (block?.type === "server_tool_use" && block.name === "web_fetch") {
                pushNativeSearchEvent(nativeSearchEvents, `${kind}.content_block_start.server_tool_use.web_fetch`);
                const url = typeof block.input?.url === "string" ? block.input.url : undefined;
                nativeSearchCalls.push({
                    id: block.id,
                    provider: kind,
                    status: "in_progress",
                    actionType: block.name,
                    urls: url ? [url] : undefined,
                    raw: block,
                });
                onUpdate?.({
                    content: [{ type: "text", text: accumulatedText || `Reading ${url ?? "a page"} with ${providerName}...` }],
                    details: { streaming: true, fetching: true }
                });
            } else if (block?.type === "web_fetch_tool_result") {
                pushNativeSearchEvent(nativeSearchEvents, `${kind}.content_block_start.web_fetch_tool_result`);
                collectFetch(block);
            } else if (block?.type === "web_search_tool_result") {
                pushNativeSearchEvent(nativeSearchEvents, `${kind}.content_block_start.web_search_tool_result`);
                const call = nativeSearchCalls.find((item) => item.id === block.tool_use_id);
                if (call) call.status = "completed";
                else nativeSearchCalls.push({ id: block.tool_use_id, provider: kind, status: "completed", actionType: "web_search", raw: block });
                if (Array.isArray(block.content)) {
                    for (const result of block.content) collectSource(result, block.tool_use_id);
                } else if (block.content?.type === "web_search_tool_result_error") {
                    pushUniqueSearchResult(searchResults, {
                        status: block.content.error_code,
                        source: `${kind}.web_search_tool_result_error`,
                        type: block.content.type,
                        raw: block,
                    });
                }
            }
        } else if (event.type === "content_block_delta") {
            const delta = event.delta;
            if (delta?.type === "text_delta") {
                accumulatedText += delta.text || "";
                onUpdate?.({
                    content: [{ type: "text", text: accumulatedText }],
                    details: { streaming: true }
                });
            } else if (delta?.type === "citations_delta") {
                const citation = delta.citation;
                if (citation?.type === "web_search_result_location" && citation.url) {
                    const detail = {
                        citedText: citation.cited_text,
                        title: citation.title || titleFromUrl(citation.url),
                        url: citation.url,
                        source: `${kind}.citations_delta`,
                        type: citation.type,
                        raw: citation,
                    };
                    citations.push({ citedText: detail.citedText, title: detail.title, url: detail.url });
                    pushUniqueSearchResult(searchResults, detail);
                }
            }
        } else if (event.type === "error") {
            throw new Error(event.error?.message || JSON.stringify(event.error || event));
        }
    };

    const result = (): StreamResult => {
        const cited = applyTextCitations(accumulatedText || "No answer available.", citations);
        const citationDetails = citations.map((citation) => ({
            title: citation.title || titleFromUrl(citation.url),
            url: citation.url,
            citedText: citation.citedText,
            source: `${kind}.citation`,
            type: "citation",
            raw: citation,
        }));
        mergeSearchResultMetadata(searchResults, citationDetails);
        const sanitizedSearchResults = sanitizeSearchResults(searchResults);
        const sanitizedCitations = sanitizeSearchResults(citationDetails);
        mergeSearchResultMetadata(sanitizedSearchResults, sanitizedCitations);
        const derivedSources = deriveSources(sanitizedSearchResults, sanitizedCitations);

        return {
            text: cited.text,
            sources: cited.sources.length ? normalizeCitedSources(cited.sources) : derivedSources,
            providerKind: kind,
            nativeSearchUsed: nativeSearchEvents.length > 0 || nativeSearchCalls.length > 0 || sanitizedSearchResults.length > 0,
            nativeSearchEvents,
            nativeSearchCalls,
            searchQueries: nativeSearchCalls.flatMap((call) => call.queries || []),
            searchResults: sanitizedSearchResults,
            citations: sanitizedCitations,
            ...(urlMetadata.length ? { urlContextMetadata: { urlMetadata } } : {}),
        };
    };
    return { onEvent, result };
}
