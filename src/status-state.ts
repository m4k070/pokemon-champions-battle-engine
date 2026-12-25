import type { StatusCondition } from './types.js';
import { SYSTEM_RANDOM } from './rng.js';
import type { RandomSource } from './rng.js';

// ねむりの残りターン・猛毒の経過ターンは、その状態のときにだけ存在する値なので、
// 状態の種類ごとに持たせる。これにより「やけどなのに残りターンがある」といった
// 意味を持たない組み合わせが型として作れなくなる。
// StatusCondition に状態を追加すると、既定では付随データを持たない状態として扱われる。
type PlainStatusCondition = Exclude<StatusCondition, 'sleep' | 'freeze' | 'badly-poisoned'>;

export type StatusState =
  | { kind: 'none' }
  | { kind: PlainStatusCondition }
  // turnsLeft: あと何回の行動を眠って過ごすか。0 なら次に動こうとしたときに目を覚ます。
  | { kind: 'sleep'; turnsLeft: number }
  // failedActions: こおって動けなかった回数。
  | { kind: 'freeze'; failedActions: number }
  | { kind: 'badly-poisoned'; elapsedTurns: number };

// 状態異常なし。値を持たないため定数として共有できる。
export const NO_STATUS: StatusState = { kind: 'none' };

// ねむりで動けない行動の回数。1回目は必ず動けず、2回目に 1/3 で目を覚まし、3回目には必ず目を覚ます（本編は1〜3回の等確率）。
// 出典: serebii.net/pokemonchampions/statusconditions.shtml、pokemon-zone.com/champions/status、gamewith.jp/pokemon-champions/546478。
const SLEEP_WAKE_ON_SECOND_ACTION_CHANCE = 1 / 3;

// 状態異常を受けた直後の状態を作る。
// ねむりで動けない回数は乱数で決まり、猛毒の経過ターンは0から数え始める。
export function createStatusState(status: StatusCondition, rng: RandomSource = SYSTEM_RANDOM): StatusState {
  if (status === 'sleep') {
    return { kind: 'sleep', turnsLeft: rng.next() < SLEEP_WAKE_ON_SECOND_ACTION_CHANCE ? 1 : 2 };
  }
  if (status === 'freeze') {
    return { kind: 'freeze', failedActions: 0 };
  }
  if (status === 'badly-poisoned') {
    return { kind: 'badly-poisoned', elapsedTurns: 0 };
  }
  return { kind: status };
}

// 状態異常の種類だけを取り出す（状態異常でなければ null）。
export function statusConditionOf(state: StatusState): StatusCondition | null {
  return state.kind === 'none' ? null : state.kind;
}

// スナップショット等で複製する。
// オブジェクトスプレッドは union を分配せず判別子が潰れるため、種類ごとに作り直す。
export function cloneStatusState(state: StatusState): StatusState {
  if (state.kind === 'sleep') {
    return { kind: 'sleep', turnsLeft: state.turnsLeft };
  }
  if (state.kind === 'freeze') {
    // 回数を持たない古いスナップショットは、まだ数えていないものとして扱う。
    return { kind: 'freeze', failedActions: state.failedActions ?? 0 };
  }
  if (state.kind === 'badly-poisoned') {
    return { kind: 'badly-poisoned', elapsedTurns: state.elapsedTurns };
  }
  return { kind: state.kind };
}
