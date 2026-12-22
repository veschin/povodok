/** Text of the n-th content block; empty for an image block or a missing block. */
export const textOf = (result: { content: ReadonlyArray<{ type?: string; text?: string }> }, index = 0): string => {
	const block = result.content[index];
	return block?.type === "image" ? "" : (block?.text ?? "");
};

/** A schema builder for a fake host: every method answers a chain; an object keeps its shape and a partial(). */
export function chainZod(): unknown {
	const chain = (extra: Record<string, unknown> = {}): unknown =>
		new Proxy(extra, { get: (target, property) => (property in target ? (target as Record<string, unknown>)[property as string] : () => chain()) });
	const object = (shape: Record<string, unknown>): unknown => chain({ shape, partial: () => object(shape) });
	return new Proxy({ object }, { get: (target, property) => (property in target ? (target as Record<string, unknown>)[property as string] : () => chain()) });
}
