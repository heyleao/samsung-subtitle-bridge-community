type IndexedCue = { time: number; clusterPosition: number; relativePosition?: number };

/** Coalesce only neighboring indexed captions, never gaps spanning video clusters. */
export function captionReadPlan(entries: readonly IndexedCue[], pending: readonly number[]): number[][] {
  const groups: number[][] = [];
  for (const ordinal of pending) {
    const cue = entries[ordinal]!, group = groups.at(-1);
    const first = group ? entries[group[0]!]! : undefined;
    const previous = group ? entries[group.at(-1)!]! : undefined;
    if (group && group.length < 8 && first?.relativePosition !== undefined && previous?.relativePosition !== undefined && cue.relativePosition !== undefined &&
        cue.clusterPosition === first.clusterPosition && cue.time >= previous.time && cue.relativePosition >= previous.relativePosition &&
        cue.relativePosition - previous.relativePosition <= 4096 && cue.relativePosition - first.relativePosition <= 8192) {
      group.push(ordinal);
    } else groups.push([ordinal]);
  }
  return groups;
}
