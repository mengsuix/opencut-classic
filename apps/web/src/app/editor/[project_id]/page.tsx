"use client";

import dynamic from "next/dynamic";

// The editor is entirely client-side (WebGPU compositor, OPFS, module-level
// singletons). Rendering it on the server only produced a loading spinner while
// still evaluating its whole module graph there, so load it client-only.
const EditorPage = dynamic(() => import("./editor-page"), {
	ssr: false,
	loading: () => <div className="bg-background h-screen w-screen" />,
});

export default function Editor() {
	return <EditorPage />;
}
