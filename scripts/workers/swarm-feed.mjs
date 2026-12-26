import { MAX_POST_BYTES, truncateUtf8 } from "./constants.mjs";
import { mentionsMember } from "./native-swarm.mjs";

const RUNNING_STATES = new Set(["starting", "working", "running"]);

function ranDuring(worker, swarm) {
  const startsBeforeEnd = Date.parse(worker.startedAt) <= Date.parse(swarm.updatedAt);
  const endsAfterStart = RUNNING_STATES.has(worker.state) || Date.parse(worker.updatedAt) >= Date.parse(swarm.startedAt);
  return swarm.startedAt !== null && startsBeforeEnd && endsAfterStart;
}

function shownWorkers(workers, swarm) {
  if (!swarm || swarm.isCurrent) return workers;
  return workers.filter((worker) => worker.source === "native" || ranDuring(worker, swarm));
}

function nativePosts({ swarm, posts }, workers) {
  const names = workers
    .filter((worker) => worker.source !== "reviewer")
    .map((worker) => ({ id: worker.id, name: worker.source === "native" ? worker.displayName : worker.id }));
  const uses = new Map();
  let time = -Infinity;
  return [...posts]
    .sort((a, b) => a.seq - b.seq)
    .map(({ seq, agent, text, at }) => {
      const use = (uses.get(seq) ?? 0) + 1;
      uses.set(seq, use);
      if (at !== null) time = Date.parse(at);
      const from = `native:${agent}`;
      const post = {
        key: `n:${swarm.id}:${seq}${use > 1 ? `:${use}` : ""}`,
        source: "native",
        seq,
        from,
        to: names.filter(({ id, name }) => id !== from && mentionsMember(text, name)).map(({ id }) => id),
        toAll: mentionsMember(text, "all"),
        at,
        kind: "post",
        text,
      };
      return { time, post };
    });
}

function ownPosts(source, posts, shownIds) {
  return posts
    .filter(({ from, to }) => shownIds.has(from) || to.some((id) => shownIds.has(id)))
    .map((post) => ({
      time: post.at === null ? -Infinity : Date.parse(post.at),
      post: { source, seq: null, toAll: false, ...post },
    }));
}

export function buildSwarmFeed({ native, workers, workerPosts = [], reviewPosts = [] }) {
  const shown = shownWorkers(workers, native.swarm);
  const idsOf = (source) => new Set(shown.filter((worker) => worker.source === source).map((worker) => worker.id));
  const timed = [
    ...nativePosts(native, shown),
    ...ownPosts("deepseek", workerPosts, idsOf("deepseek")),
    ...ownPosts("reviewer", reviewPosts, idsOf("reviewer")),
  ].sort((a, b) => (a.time === b.time ? 0 : a.time - b.time));
  return {
    posts: timed.map(({ post }) => ({ ...post, text: truncateUtf8(post.text, MAX_POST_BYTES) })),
    leftOut: 0,
    memberIds: shown.map((worker) => worker.id),
  };
}
