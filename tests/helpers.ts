/** Text of the n-th content block; empty for an image block or a missing block. */
export const textOf = (result: { content: ReadonlyArray<{ type?: string; text?: string }> }, index = 0): string => {
	const block = result.content[index];
	return block?.type === "image" ? "" : (block?.text ?? "");
};
