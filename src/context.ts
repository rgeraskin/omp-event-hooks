// The context message: built once per session from the outputs of the context hooks and inserted into every request
// to the model. Pure functions without omp imports.

export interface ContextMessage {
	role: "user";
	content: { type: "text"; text: string }[];
	timestamp: number;
}

interface Message {
	role: string;
}

/**
 * The texts joined by a blank line, each without trailing whitespace, or undefined when there is nothing to send.
 * Nothing else is added: no header, no wrapper, no note of the extension's own.
 */
export function contextMessage(texts: readonly string[], timestamp: number): ContextMessage | undefined {
	const parts = texts.map(text => text.trimEnd()).filter(text => text.trim() !== "");
	if (parts.length === 0) return undefined;
	return { role: "user", content: [{ type: "text", text: parts.join("\n\n") }], timestamp };
}

// The insertion point and the copy follow the `context` handler of `registerSessionHooks` in
// src/hooks/session-hooks.ts of andrebrait/omp-hooks-plus at commit 52603b2 (MIT), see THIRD_PARTY_NOTICES.txt.
/**
 * `messages` with a copy of `message` inserted after the leading compaction and branch summaries, so it sits at the
 * same place in every request and the request prefix stays byte-identical for the prompt cache. The copy keeps a
 * handler that edits request messages in place from changing the held bytes.
 */
export function insertContext<M extends Message>(messages: readonly M[], message: ContextMessage): M[] {
	const result = [...messages];
	let index = 0;
	while (result[index]?.role === "compactionSummary" || result[index]?.role === "branchSummary") index++;
	result.splice(index, 0, structuredClone(message) as unknown as M);
	return result;
}
