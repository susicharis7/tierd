import type { EvaluationReport } from "../../../repositories/evaluationRepository";

const CARD = "rounded-[14px] border border-cream/15 bg-ink/55 p-3.5";
const CARD_TITLE = "font-mono-jb text-[10px] uppercase tracking-[0.12em] text-cream/80";
const ROW = "rounded-[10px] border border-cream/10 bg-ink-2/80 px-3 py-2";
const SMALL = "font-mono-jb text-[11px] text-muted-ink leading-[1.55]";
const POINTS = "font-mono-jb text-[11px] text-orange shrink-0";

function signed(points: number) {
  return points >= 0 ? `+${points}` : String(points);
}

/** Why an evaluation gave this many points: a short summary, then the details. */
const EvaluationResultDetails = ({
  report,
  aiSummary,
  privateRepoCount,
}: {
  report: EvaluationReport;
  aiSummary: string;
  privateRepoCount: number;
}) => (
  <>
    <div className={CARD}>
      <p className={CARD_TITLE}>in short</p>
      <ul className="mt-2 space-y-1.5">
        {report.summary.map((line) => (
          <li key={line} className="font-mono-jb text-[12px] text-cream leading-[1.6]">
            {line}
          </li>
        ))}
      </ul>
      {aiSummary && <p className={`mt-2 ${SMALL}`}>{aiSummary}</p>}
    </div>

    <div className={CARD}>
      <div className="flex items-center justify-between gap-3">
        <p className={CARD_TITLE}>where your points came from</p>
        <p className={POINTS}>{signed(report.activityPoints)}</p>
      </div>
      <div className="mt-2.5 space-y-2">
        {report.components.map((component) => (
          <details key={component.key} className={ROW}>
            <summary className="cursor-pointer">
              <span className="inline-flex w-[calc(100%-1.25rem)] items-center justify-between gap-3 align-middle">
                <span className="font-grot font-bold text-[13px] text-cream">{component.label}</span>
                <span className={POINTS}>
                  {signed(component.points)} of {component.max}
                </span>
              </span>
              <span className="mt-1.5 block h-1.5 rounded-full bg-cream/10 overflow-hidden" aria-hidden>
                <span
                  className="block h-full rounded-full bg-orange"
                  style={{ width: `${Math.min(100, (component.points / component.max) * 100)}%` }}
                />
              </span>
            </summary>
            <ul className="mt-2 space-y-1">
              {component.parts.map((part) => (
                <li key={part.label} className={`flex justify-between gap-3 ${SMALL}`}>
                  <span>
                    <span className="text-cream/85">{part.label}:</span> {part.detail}
                  </span>
                  <span className="shrink-0 text-cream/85">
                    {signed(part.points)}
                    {part.max ? ` of ${part.max}` : ""}
                  </span>
                </li>
              ))}
            </ul>
          </details>
        ))}
      </div>
      <p className={`mt-2.5 ${SMALL}`}>
        Each extra day, contribution or project adds a little less than the one before, so nobody
        reaches the full maximum in GitHub, Projects or Community.
      </p>
    </div>

    {report.grades.length > 0 && (
      <div className={CARD}>
        <div className="flex items-center justify-between gap-3">
          <p className={CARD_TITLE}>your grades and why</p>
          <p className={POINTS}>{signed(report.aiPoints)}</p>
        </div>
        <p className={`mt-1.5 ${SMALL}`}>
          3 is typical and changes nothing. Higher grades add points, lower ones take some off.
          {report.lowConfidence && " The AI had little to go on, so your grades count for half."}
          {privateRepoCount > 0 &&
            ` Includes ${privateRepoCount} private ${privateRepoCount === 1 ? "repo" : "repos"} you shared. That summary has been deleted.`}
        </p>
        <div className="mt-2.5 space-y-2">
          {report.grades.map((item) => (
            <div key={item.key} className={ROW}>
              <div className="flex items-center justify-between gap-3">
                <span className="font-grot font-bold text-[13px] text-cream capitalize">
                  {item.key} <span className="text-orange">{item.grade}/5</span>
                </span>
                <span className={POINTS}>{item.counted ? signed(item.points) : "not counted"}</span>
              </div>
              {item.reason && <p className={`mt-1 ${SMALL}`}>{item.reason}</p>}
              {!item.counted && (
                <p className={`mt-1 ${SMALL}`}>
                  The AI didn't point to a source we could check, so this grade didn't affect your
                  score.
                </p>
              )}
              {item.evidence.length > 0 && (
                <details className={`mt-1.5 ${SMALL}`}>
                  <summary className="cursor-pointer text-cream/85">what it's based on</summary>
                  <ul className="mt-1 space-y-1">
                    {item.evidence.map((source, index) => (
                      <li key={`${source.repo}-${index}`} className="break-words">
                        <span className="text-orange">{source.repo}:</span> {source.detail}
                      </li>
                    ))}
                  </ul>
                </details>
              )}
            </div>
          ))}
        </div>
      </div>
    )}
  </>
);

export default EvaluationResultDetails;
