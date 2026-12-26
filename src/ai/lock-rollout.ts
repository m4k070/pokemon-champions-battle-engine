import type { BattleAgent, BattleContext, AgentDecision } from './battle-agent.js';
import type { Pokemon } from '../pokemon.js';
import type { BattleSession } from '../battle-runner.js';
import type { AgentAction } from '../types.js';
import { restorePokemon, snapshotPokemon } from '../battle-snapshot.js';
import { applyPreviewSet, compatibleSets, defaultBelief, placeholderMoves } from './opponent-belief.js';
import type { Belief } from './opponent-belief.js';
import { HeuristicV1BattleAgent } from './baselines/heuristic-v1.js';
import { SeededRandom } from '../rng.js';

// 試し打ち: 候補手ごとに、その手を打ってから両側ベースライン v1 で最後まで打った勝率を比べる。
//
// こだわり系の持ち物を持ち、まだ技が固定されていない手番で使う（ValueSearchBattleAgent の lockRollout）。
// 1手先読みは「固定された後に何が起きるか」を見られず、V の特徴量にも技の固定が無いので、
// 反動で弱っていく技に自分を固定してしまう（ゴールドラッシュを特攻−6まで撃ち続ける等）。
//
// 見えない情報は使わない:
// - 本番の乱数は使わず、seed から引き直す（1回ごとに、全候補で同じ乱数・同じ相手の型にそろえる）。
// - 相手の未公開の技・持ち物・特性は信念の候補セットから1つ引く。能力値は context で見えている値。
// - まだ場に出ていない控えは、見せ合いの6体（opponentRoster）のうち場に出ていないものから引く。

export interface LockRolloutOptions {
  // 見せ合いで見えた相手の全員（6体）。種族・種族値・タイプだけを使う（型は信念から埋める）。
  opponentRoster: Pokemon[];
  // 候補手ごとの試し打ちの回数。既定 32。
  rollouts?: number;
  // 元の手よりこれ以上勝率が高いときだけ差し替える。既定 0.1（32回の比較では、小さい差は偶然と区別できない）。
  margin?: number;
  // 1回の試し打ちで進めるターン数の上限（超えたら引き分け扱い）。既定 40。
  maxTurns?: number;
}

const DEFAULT_ROLLOUTS = 32;
const DEFAULT_MARGIN = 0.1;
const DEFAULT_MAX_TURNS = 40;

export function isChoiceItem(item: Pokemon['item']): boolean {
  return item === 'choice-scarf' || item === 'choice-band' || item === 'choice-specs';
}

// 試し打ちを使う手番か: 自分がこだわり系を持ち、技がまだ固定されていない。
export function isBeforeLock(context: BattleContext): boolean {
  return !context.mustSwitch && isChoiceItem(context.self.item) && context.self.lockedMove === null;
}

// 最初の1手だけ決まっていて、その後は v1 が打つ。
class OpeningAgent implements BattleAgent {
  private pending: AgentAction | null;

  constructor(action: AgentAction, private readonly rest: BattleAgent) {
    this.pending = action;
  }

  async selectLead(team: Pokemon[]): Promise<Pokemon> {
    return team[0];
  }

  async selectAction(context: BattleContext): Promise<AgentDecision> {
    if (this.pending === null || context.mustSwitch) return this.rest.selectAction(context);
    const action = this.pending;
    this.pending = null;
    return { action };
  }
}

const speciesOf = (pokemon: Pokemon): string => pokemon.baseName ?? pokemon.name;

function drawIndex(length: number, rng: SeededRandom): number {
  return Math.floor(rng.next() * length);
}

// 場に出た相手（actual は複製の中の実物、seen は伏せた見え方）の、見えていないところを埋める。
function fillSeen(actual: Pokemon, seen: Pokemon, belief: Belief, rng: SeededRandom): void {
  actual.stats = { ...seen.stats };
  actual.maxHP = seen.maxHP;
  actual.currentHP = seen.currentHP;
  actual.substituteHP = seen.substituteHP;

  const sets = compatibleSets(seen, belief);
  const set = sets.length > 0 ? sets[drawIndex(sets.length, rng)] : undefined;
  // 配分・性格も見えない（メガシンカのときに能力値を計算し直すのに使われる）。
  actual.statPoints = set?.statPoints ?? {};
  actual.nature = set?.nature ?? null;
  const revealed = new Set(seen.moves.map((move) => move.name));
  const placeholders = placeholderMoves(seen);
  const hidden = (set?.moves ?? placeholders).filter((move) => !revealed.has(move.name));
  // 公開済みの技は元の位置に残す（こだわり・アンコールの固定と「見えた技」は、技の位置で記録されている）。
  const lastFixed = Math.max(-1, actual.lockedMove ?? -1, actual.encoredMoveIndex ?? -1, ...actual.moves.flatMap((move, index) => revealed.has(move.name) ? [index] : []));
  const moves: Pokemon['moves'] = [];
  for (let index = 0; index < 4; index++) {
    const known = actual.moves[index];
    if (known !== undefined && revealed.has(known.name)) {
      moves.push(known);
      continue;
    }
    const next = hidden.shift() ?? (index < lastFixed ? placeholders[0] : undefined);
    if (next === undefined) break;
    moves.push({ ...next });
  }
  actual.moves = moves;
  if (seen.item === null && !actual.itemUsed) actual.item = set?.item ?? null;
  if (seen.ability === 'none') actual.ability = set?.ability ?? 'none';
}

// 複製した対戦の相手側を、自分から見えている情報と信念だけで作り直す。
export function hideOpponent(fork: BattleSession, context: BattleContext, side: 0 | 1, belief: Belief, opponentRoster: Pokemon[], rng: SeededRandom): void {
  const team = side === 0 ? fork.teamB : fork.teamA;
  const seenTeam = context.opponentTeam;
  const appeared = new Set(seenTeam.filter((pokemon) => pokemon.hasAppeared).map(speciesOf));
  const pool = opponentRoster.filter((pokemon) => !appeared.has(speciesOf(pokemon)));
  for (const [index, seen] of seenTeam.entries()) {
    if (seen.hasAppeared) {
      fillSeen(team[index], seen, belief, rng);
      continue;
    }
    if (pool.length === 0) throw new Error('opponentRoster に、まだ場に出ていない相手の控えが足りない（見せ合いの全員を渡す）');
    const [drawn] = pool.splice(drawIndex(pool.length, rng), 1);
    const bench = restorePokemon(snapshotPokemon(drawn));
    applyPreviewSet(bench, belief, drawIndex(1_000_000, rng));
    team[index] = bench;
  }
}

// 候補手ごとの、試し打ちの勝率（引き分けは 0.5）。actions と同じ並びで返す。
export async function rolloutWinRates(context: BattleContext, actions: AgentAction[], options: LockRolloutOptions, belief: Belief, rng: SeededRandom): Promise<number[]> {
  const { session, side } = context;
  if (session === undefined || side === undefined) throw new Error('試し打ちには context.session と context.side が要る');
  const rollouts = options.rollouts ?? DEFAULT_ROLLOUTS;
  const maxTurns = options.maxTurns ?? DEFAULT_MAX_TURNS;
  const scores = actions.map(() => 0);
  for (let round = 0; round < rollouts; round++) {
    const seed = Math.floor(rng.next() * 4294967296);
    for (const [index, action] of actions.entries()) {
      const fork = session.fork({ rngSeed: seed });
      hideOpponent(fork, context, side, belief, options.opponentRoster, new SeededRandom(seed + 1));
      const mine = new OpeningAgent(action, new HeuristicV1BattleAgent(new SeededRandom(seed + 2)));
      const theirs = new HeuristicV1BattleAgent(new SeededRandom(seed + 3));
      for (let turn = 0; turn < maxTurns && !fork.isFinished(); turn++) {
        await (side === 0 ? fork.playTurn(mine, theirs) : fork.playTurn(theirs, mine));
      }
      const winner = fork.winner();
      scores[index] += winner === null ? 0.5 : winner === side ? 1 : 0;
    }
  }
  return scores.map((score) => score / rollouts);
}

function sameAction(a: AgentAction, b: AgentAction): boolean {
  if (a.type === 'move' && b.type === 'move') return a.moveIndex === b.moveIndex;
  if (a.type === 'switch' && b.type === 'switch') return a.pokemonIndex === b.pokemonIndex;
  return false;
}

// 元の手と候補手を試し打ちで比べ、はっきり良い手があれば差し替える（無ければ元の手のまま）。
export async function refineBeforeLock(
  context: BattleContext,
  decision: AgentDecision,
  candidates: { action: AgentAction; label: string }[],
  options: LockRolloutOptions,
  rng: SeededRandom,
  belief: Belief = context.belief ?? defaultBelief(),
): Promise<AgentDecision> {
  const chosen = candidates.findIndex((candidate) => sameAction(candidate.action, decision.action));
  if (candidates.length < 2 || chosen < 0) return decision;
  const rates = await rolloutWinRates(context, candidates.map((candidate) => candidate.action), options, belief, rng);
  const best = rates.indexOf(Math.max(...rates));
  if (best === chosen || rates[best] - rates[chosen] < (options.margin ?? DEFAULT_MARGIN)) return decision;
  const percent = (rate: number) => `${(rate * 100).toFixed(0)}%`;
  return {
    action: candidates[best].action,
    reasoning: `試し打ち: ${candidates[best].label} (勝率 ${percent(rates[best])}、元の手 ${candidates[chosen].label} ${percent(rates[chosen])})`,
  };
}
