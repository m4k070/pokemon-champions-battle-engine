import type { Belief } from './opponent-belief.js';
import type { Pokemon } from '../pokemon.js';
import type { AgentAction, WeatherType } from '../types.js';
import type { BattleSession } from '../battle-runner.js';
import { createStruggleMove } from '../move.js';
import { SYSTEM_RANDOM } from '../rng.js';
import type { RandomSource } from '../rng.js';

export interface StealthRockView {
  self: boolean;
  opponent: boolean;
}

// まきびし・どくびしの層数（自分側・相手側の場）。
// 設置技は「相手の場に置く」ので、self は自分が受ける側の層数になる。
export interface HazardLayersView {
  self: number;
  opponent: number;
}

export interface BattleFieldView {
  weather: WeatherType | null;
  weatherTurnsLeft: number;
  // 地形（サイコフィールド等）。エージェントが技の価値を判断するのに必要。
  terrain: 'psychic-terrain' | 'electric-terrain' | 'grassy-terrain' | 'misty-terrain' | null;
  terrainTurnsLeft: number;
  trickRoom: boolean;
  trickRoomTurnsLeft: number;
  stealthRock: StealthRockView;
  spikes: HazardLayersView;
  toxicSpikes: HazardLayersView;
}

export interface BattleContext {
  turn: number;
  // 分岐探索用。エージェントが局面を複製して1手先を試すときに使う（runBattle 経由なら常に入る）。
  side?: 0 | 1;
  session?: BattleSession;
  self: Pokemon;
  selfTeam: Pokemon[];
  opponent: Pokemon;
  // 相手の選出（3体）。不完全情報では、まだ場に出ていない控え（hasAppeared が false）の正体は実戦では分からないので、
  // 判断に使わないこと（HP・残数の数え方は変わらないので、特徴量の HP・残数はそのまま使える）。
  opponentTeam: Pokemon[];
  canMegaEvolve: boolean;
  // 技を選べず交代先だけを選ぶ場面（瀕死による強制交代 / pivot技の攻撃後交代）。
  mustSwitch: boolean;
  field: BattleFieldView;
  recentLog: string[];
  // この側から見た相手の型の信念（BattleSession の beliefs。指定が無ければ既定の信念）。
  belief?: Belief;
}

export interface AgentDecision {
  action: AgentAction;
  reasoning?: string;
}

export interface BattleAgent {
  selectLead(team: Pokemon[]): Promise<Pokemon>;
  selectAction(context: BattleContext): Promise<AgentDecision>;
}

export interface LegalActions {
  moves: { index: number; move: Pokemon['moves'][number] }[];
  switches: { index: number; pokemon: Pokemon }[];
  canMegaEvolve: boolean;
}

// PP切れ・こだわり系拘束・交代必須状況を踏まえた合法手の一覧。
// RandomBattleAgentとLLM系エージェント双方が同じ判定ロジックに乗るための共通ヘルパー。
export function getLegalActions(context: BattleContext): LegalActions {
  // 溜め技を溜めている間は、その技を撃つしかない（PPは消費済みなので 0 でも撃てる。交代・メガシンカもできない）。
  const chargingIndex = context.mustSwitch ? null : context.self.chargingMoveIndex;
  if (chargingIndex !== null) {
    return { moves: [{ index: chargingIndex, move: context.self.moves[chargingIndex] }], switches: [], canMegaEvolve: false };
  }

  // mustSwitchの場面（瀕死交代・pivot技の攻撃後交代）では技を選べない。
  const moves = context.mustSwitch
    ? []
    : context.self.moves
        .map((move, index) => ({ move, index }))
        .filter(({ move, index }) => move.pp > 0 && context.self.canUseMove(index))
        .map(({ move, index }) => ({ index, move }));

  // わるあがき: 技のPPがすべて尽きたときの最後の手段。
  // index = -1 がその印で、runner 側がわるあがきに差し替える。
  // 交代できる場合にこれを選ぶかは方策の判断に任せる（ヒューリスティックは交代を優先する）。
  if (!context.mustSwitch && moves.length === 0) {
    moves.push({ index: -1, move: createStruggleMove() });
  }

  const switches = context.selfTeam
    .map((pokemon, index) => ({ pokemon, index }))
    .filter(({ pokemon }) => !pokemon.isFainted && pokemon !== context.self);

  return { moves, switches, canMegaEvolve: context.canMegaEvolve };
}

// PP切れ・こだわり系拘束を踏まえて合法手からランダムに選ぶ既定のエージェント。
// 高速・決定論的な検証用途（大量のアーキタイプ対戦など）にはこちらを使う。
export class RandomBattleAgent implements BattleAgent {
  // 行動選択の乱数も外から差し替える（seed 固定で対戦全体を再現するため）。
  constructor(private readonly rng: RandomSource = SYSTEM_RANDOM) {}

  async selectLead(team: Pokemon[]): Promise<Pokemon> {
    return team[0];
  }

  async selectAction(context: BattleContext): Promise<AgentDecision> {
    const { moves, switches, canMegaEvolve } = getLegalActions(context);

    if (moves.length === 0) {
      if (switches.length === 0) {
        return { action: { type: 'forfeit' } };
      }
      return { action: { type: 'switch', pokemonIndex: switches[0].index } };
    }

    const { index } = moves[Math.floor(this.rng.next() * moves.length)];
    // メガシンカできるならまず進化しておく、というシンプルな既定方針
    // （高速・決定論的な検証用途のためタイミングの駆け引きまでは考慮しない）。
    return { action: { type: 'move', moveIndex: index, target: 0, megaEvolve: canMegaEvolve || undefined } };
  }
}
