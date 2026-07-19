// Structural mirror of the SDK's AcpRuntimeEvent union (types.openclaw-CXiJ86ZN.d.ts:126-153),
// so pure mapping code is testable without importing the SDK. runtime.ts yields these as AcpRuntimeEvent.
export type AcpEvent =
  | { type: "text_delta"; text: string; stream?: "output" | "thought"; tag?: string }
  | { type: "status"; text: string; tag?: string; used?: number; size?: number }
  | { type: "tool_call"; text: string; tag?: string; toolCallId?: string; status?: string; title?: string }
  | { type: "done"; stopReason?: string }
  | { type: "error"; message: string; code?: string; detailCode?: string; retryable?: boolean };

export interface AcpHandleState { pane: string; transcriptPath: string; }
