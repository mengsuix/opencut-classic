import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { cn } from "@/utils/ui";

export function ReactMarkdownWrapper({
	children,
	inline = false,
}: {
	children: string;
	inline?: boolean;
}) {
	return (
		<ReactMarkdown
			remarkPlugins={[remarkGfm]}
			components={{
				a: ({ className: linkClassName, children, ...props }) => (
					<a
						className={cn("text-primary hover:underline", linkClassName)}
						target="_blank"
						rel="noopener noreferrer"
						{...props}
					>
						{children}
					</a>
				),
				strong: ({ children }) => (
					<strong className="text-foreground font-semibold">{children}</strong>
				),
				code: ({ className: codeClassName, children, ...props }) => (
					<code
						className={cn(
							"rounded border border-destructive/20 bg-destructive/5 px-1.5 py-0.5 font-mono text-[0.85em] text-red-700 dark:text-red-300",
							codeClassName,
						)}
						{...props}
					>
						{children}
					</code>
				),
				p: ({ className: paragraphClassName, children, ...props }) =>
					inline ? (
						<span className={cn("m-0", paragraphClassName)} {...props}>
							{children}
						</span>
					) : (
						<p className={cn("m-0", paragraphClassName)} {...props}>
							{children}
						</p>
					),
				ul: ({ className: listClassName, children, ...props }) => (
					<ul
						className={cn("my-1 list-disc space-y-0.5 pl-4", listClassName)}
						{...props}
					>
						{children}
					</ul>
				),
				ol: ({ className: listClassName, children, ...props }) => (
					<ol
						className={cn("my-1 list-decimal space-y-0.5 pl-4", listClassName)}
						{...props}
					>
						{children}
					</ol>
				),
				li: ({ className: itemClassName, children, ...props }) => (
					<li className={cn("m-0", itemClassName)} {...props}>
						{children}
					</li>
				),
				h1: ({ className: headingClassName, children, ...props }) => (
					<h1
						className={cn("mt-2 mb-1 text-base font-semibold", headingClassName)}
						{...props}
					>
						{children}
					</h1>
				),
				h2: ({ className: headingClassName, children, ...props }) => (
					<h2
						className={cn("mt-2 mb-1 text-sm font-semibold", headingClassName)}
						{...props}
					>
						{children}
					</h2>
				),
				h3: ({ className: headingClassName, children, ...props }) => (
					<h3
						className={cn("mt-2 mb-1 text-sm font-medium", headingClassName)}
						{...props}
					>
						{children}
					</h3>
				),
				blockquote: ({ className: quoteClassName, children, ...props }) => (
					<blockquote
						className={cn(
							"border-muted-foreground/30 my-1 border-l-2 pl-2 italic",
							quoteClassName,
						)}
						{...props}
					>
						{children}
					</blockquote>
				),
				hr: ({ className: ruleClassName, ...props }) => (
					<hr className={cn("border-border my-2", ruleClassName)} {...props} />
				),
				table: ({ className: tableClassName, children, ...props }) => (
					<div className="my-1.5 w-full overflow-x-auto">
						<table
							className={cn("w-full border-collapse text-xs", tableClassName)}
							{...props}
						>
							{children}
						</table>
					</div>
				),
				thead: ({ className: headClassName, children, ...props }) => (
					<thead className={cn("bg-muted-foreground/10", headClassName)} {...props}>
						{children}
					</thead>
				),
				th: ({ className: cellClassName, children, ...props }) => (
					<th
						className={cn(
							"border-border border px-2 py-1 text-left font-semibold",
							cellClassName,
						)}
						{...props}
					>
						{children}
					</th>
				),
				td: ({ className: cellClassName, children, ...props }) => (
					<td
						className={cn("border-border border px-2 py-1 align-top", cellClassName)}
						{...props}
					>
						{children}
					</td>
				),
				pre: ({ className: preClassName, children, ...props }) => (
					<pre
						className={cn(
							"bg-muted-foreground/10 my-1.5 overflow-x-auto rounded p-2",
							preClassName,
						)}
						{...props}
					>
						{children}
					</pre>
				),
			}}
		>
			{children}
		</ReactMarkdown>
	);
}
