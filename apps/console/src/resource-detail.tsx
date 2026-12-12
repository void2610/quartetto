export { AgentDetailView } from "./agent-detail.js";
export { HostDetailView } from "./host-detail.js";

/** エージェント詳細の読み込み中の形 (Loading.dc.html) */
export function ResourceSkeleton() {
  return (
    <div className="page-wrap" aria-busy="true" aria-label="読み込み中">
      <div className="page-inner">
        <div className="exec-card" aria-hidden="true">
          <div style={{ display: "flex", gap: 12, alignItems: "center" }}>
            <div className="sk" style={{ width: 44, height: 44, borderRadius: 14 }} />
            <div style={{ flex: 1, display: "flex", flexDirection: "column", gap: 8 }}>
              <div className="sk" style={{ width: 140, height: 16 }} />
              <div className="sk" style={{ width: 200, height: 12 }} />
            </div>
            <div className="sk" style={{ width: 70, height: 24, borderRadius: 999 }} />
          </div>
          <div className="sk" style={{ width: "100%", height: 6, borderRadius: 999 }} />
          <div className="sk" style={{ width: "100%", height: 44, borderRadius: 14 }} />
        </div>
        <div className="section-card bordered" aria-hidden="true">
          <div className="sk" style={{ width: 60, height: 12 }} />
          <div className="sk" style={{ width: "70%", height: 14 }} />
          <div className="sk" style={{ width: "55%", height: 14 }} />
          <div className="sk" style={{ width: "66%", height: 14 }} />
        </div>
      </div>
    </div>
  );
}
