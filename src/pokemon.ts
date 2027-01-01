import type { BaseStats, MoveData, StatusCondition, Stats, StatStageKey, StatStages, TypeName, FormName, FormDefinition, FormChangeResult } from './types.js';
import type { BattleEngine } from './battle-engine.js';
import type { AbilityName } from './ability-names.js';
import type { ItemName } from './item-names.js';
import { createStatusState, statusConditionOf, NO_STATUS } from './status-state.js';
import { SYSTEM_RANDOM } from './rng.js';
import type { RandomSource } from './rng.js';
import type { StatusState } from './status-state.js';
import type { NatureInput, StatPointsInput } from './rules/stat-point-system.js';
import { StatPointSystem } from './rules/stat-point-system.js';

// 実数値計算はChampions固有ルールの一部なのでStatPointSystemに集約する
// （Pokemon側に独自実装を持たせると能力ポイント・性格の反映漏れが起きるため）。
const statPointSystem = new StatPointSystem();

const STAT_STAGE_MIN = -6;
const STAT_STAGE_MAX = 6;

// Object.create の戻り値は any なので、プロトタイプと同じ型を返す形で型を付ける。
const createWithPrototype: <T extends object>(prototype: T) => T = Object.create;

// 同じプロトタイプ（メソッド）を持つ浅い複製。フィールドを差し替えても元の個体は変わらない
// （配列・オブジェクトのフィールドは共有する）。不完全情報モードの伏せた視点や PIMC の決定化で使う。
export function shallowClonePokemon(pokemon: Pokemon): Pokemon {
  return Object.assign(createWithPrototype(Pokemon.prototype), pokemon);
}

function zeroStatStages(): StatStages {
  return { ATK: 0, DEF: 0, SPATK: 0, SPDEF: 0, SPEED: 0 };
}

export interface PokémonConstructorData {
  name: string;
  types: TypeName[];
  ability: AbilityName;
  item: ItemName | null;
  baseStats: BaseStats;
  stats?: Stats;
  // 能力ポイント（1ポイント=実数値1）。省略時は無振り。statsを直接渡した場合は使われない。
  statPoints?: StatPointsInput;
  // 性格。省略時は無補正。statsを直接渡した場合は使われない。
  nature?: NatureInput;
  moves?: MoveData[];
  level?: number;
  currentHP?: number;
  // 状態異常。ねむりの残りターン・猛毒の経過ターンも含めてこの1値で表す。
  statusState?: StatusState;
  baseName?: string;
  isMega?: boolean;
  itemUsed?: boolean;
  abilityRevealed?: boolean;
  lockedMove?: number | null;
  statStages?: StatStages;
  isSeeded?: boolean;
  // ちょうはつ: trueの間、攻撃技を使えない（2〜4ターン）。交代で解除。
  tauntTurnsLeft?: number;
  // あくび（ねむけ）: このターン終了時にねむりになる。交代で解除。
  drowsyUntilTurn?: number | null;
  // みがわり: 身代わりの残りHP（0 なら場に出ていない）。
  substituteHP?: number;
  // 体重（kg）。くさむすび・けたぐり・ヘビーボンバーの威力計算に使う。
  weightKg?: number;
  // ふいうちの判定用: そのターン攻撃技を選んでいるか（BattleRunner が毎ターン設定する）。
  intendsToAttackThisTurn?: boolean;
  // ほえる・ドラゴンテール: 控えと強制交代させられたか（BattleRunner が交代を実行する）。
  forcedOut?: boolean;
  // まもる: このターン相手の技を防いでいるか。
  protecting?: boolean;
  // まもる: 連続で使った回数（成功するたびに増え、成功率が半減していく）。
  protectStreak?: number;
  // ばけのかわ: 既に身代わりになったか（バトル中は戻らない。交代しても復活しない）。
  disguiseBroken?: boolean;
  // へんげんじざい: 今回場に出てから（メガシンカ後を含む）タイプを変えたか。
  proteanChanged?: boolean;
  // でんこうそうげき等で失ったタイプ（場を離れると戻る）。
  lostTypes?: TypeName[];
  charged?: boolean;
  // もらいびで炎技を吸収した後の強化状態（場を離れると解除）。
  flashFireActive?: boolean;
  // アンコール: 直前に使った技の名前（アンコールの固定対象を決めるのに使う）。
  lastMoveName?: string | null;
  // 場に出たことがあるか（不完全情報で、相手の選出のうち見えた控えを決めるのに使う）。
  hasAppeared?: boolean;
  // アンコール: 固定中の技のインデックスと、効果が切れるターン番号。交代で解除。
  encoredMoveIndex?: number | null;
  encoredUntilTurn?: number | null;
  // こんらん: あと何回の行動で自傷の判定をするか（null ならこんらんしていない）。
  confusionTurnsLeft?: number | null;
  // 溜め技: 溜めている技の名前（null なら溜めていない）。
  chargingMoveName?: string | null;
  // はかいこうせん等: 反動で動けないターンを残している技の名前（null なら無い）。
  rechargingMoveName?: string | null;
  // きょけんとつげき: 無防備か（次に自分が行動するまで）。
  wideOpen?: boolean;
  // フォルムチェンジ（バトルスイッチ等）。現在のフォルム名と、フォルム別種族値。
  form?: FormName;
  formStats?: Record<string, FormDefinition>;
}

export class Pokemon {
  name: string;
  types: TypeName[];
  ability: AbilityName;
  item: ItemName | null;
  itemUsed: boolean;
  // 特性が観測されたか（いかくの発動・技の無効化・軽減など、外から見える挙動があったか）。
  // 不完全情報モードでは、これが false の間は相手の特性を 'none' として伏せる。
  // 持ち物と違い、特性の効果は双方から観測できるので、viewer ごとではなく個体の属性として持つ。
  abilityRevealed: boolean;
  // もらいび: ほのお技を吸収して発動中か（場を離れると解除される volatile）。
  flashFireActive: boolean;
  // じゅうでん状態（でんきにかえる）: 次のでんき技の威力が2倍になる。でんき技を使うか場を離れると解除される。
  charged: boolean;
  lockedMove: number | null;
  baseStats: BaseStats;
  statPoints: StatPointsInput;
  nature: NatureInput;
  stats: Stats;
  moves: MoveData[];
  currentHP: number;
  maxHP: number;
  // 状態異常の唯一の情報源。種類ごとに必要な値（ねむりの残りターン等）だけを持つ。
  statusState: StatusState;
  baseName: string;
  isMega: boolean;
  statStages: StatStages;
  // やどりぎのタネ: trueの間、毎ターン相手からHPを吸われる（交代で治る揮発性の状態）。
  isSeeded: boolean;
  // ちょうはつ: trueの間、攻撃技を使えない（2〜4ターン）。交代で解除。
  tauntTurnsLeft: number;
  // あくび（ねむけ）: このターン番号の終了時にねむりになる。null ならねむけではない。
  // 「残りターン数」ではなくターン番号で持つのは、あくびを使ったターンの終了では
  // 眠らず、その次のターンの終了で眠るため（比較だけで判定でき、数え漏れが起きない）。
  drowsyUntilTurn: number | null;
  // みがわり: 身代わりの残りHP。
  substituteHP: number;
  // 体重（kg）。未設定なら0として扱う（くさむすびは威力20になる）。
  weightKg: number;
  // ふいうちの判定用: そのターン攻撃技を選んでいるか。
  intendsToAttackThisTurn: boolean;
  // ほえる・ドラゴンテール: 控えと強制交代させられたか。
  forcedOut: boolean;
  // まもる: このターン相手の技を防いでいるか。
  protecting: boolean;
  // まもる: 連続で使った回数。
  protectStreak: number;
  // ばけのかわ: 既に身代わりになったか。
  disguiseBroken: boolean;
  // へんげんじざい: 場に出てから（メガシンカ後を含む）既にタイプを変えたか。
  // 発動は「場に出た時」と「メガシンカした後」の各1回だけ（それ以外の技使用では変化しない）。
  // 場に出るたび・メガシンカした時に false へ戻す。
  proteanChanged: boolean;
  // でんこうそうげき等で失ったタイプ。場に戻ると復活する（本編仕様）。
  lostTypes: TypeName[];
  // アンコール: 直前に使った技の名前。未使用なら null。
  lastMoveName: string | null;
  hasAppeared: boolean;
  // アンコール: 固定中の技のインデックス。null なら固定されていない。
  encoredMoveIndex: number | null;
  // アンコール: 効果が切れるターン番号（このターンの終了までは固定が続く）。
  encoredUntilTurn: number | null;
  // こんらん: あと何回の行動で自傷の判定をするか。0 になったら、次に行動するときに治る。null ならこんらんしていない。
  // 状態異常（statusState）とは別枠で、同時にかかる。交代で解除。
  confusionTurnsLeft: number | null;
  // 溜め技（エレクトロビーム等）: 溜めている技の名前。次のターンはこの技しか出せず、交代もできない。
  // 動けなかった・場を離れたときは溜めが失われる。
  chargingMoveName: string | null;
  // はかいこうせん等: 当てた技の名前。次のターンは反動で動けず、別の技も交代も選べない。
  rechargingMoveName: string | null;
  // きょけんとつげき: 無防備か。次に自分が行動するまで、相手の技が必中になりダメージが2倍になる。交代で解除。
  wideOpen: boolean;
  // フォルムチェンジ（バトルスイッチ等）。現在のフォルム名。formStats 未指定なら 'normal'。
  form: FormName;
  // フォルム別定義。例: ギルガルド { shield: { baseStats: {...} }, blade: { baseStats: {...} } }。未指定なら変更不可。
  formStats: Record<string, FormDefinition> | null;
  // レベル（実数値の再計算に使用）。省略時は50。
  level: number;

  constructor(data: PokémonConstructorData) {
    this.name = data.name;
    this.types = data.types;
    this.ability = data.ability;
    this.item = data.item ?? null;
    this.itemUsed = data.itemUsed ?? false;
    this.abilityRevealed = data.abilityRevealed ?? false;
    this.flashFireActive = data.flashFireActive ?? false;
    this.charged = data.charged ?? false;
    this.lockedMove = data.lockedMove ?? null;
    this.baseStats = data.baseStats;
    this.moves = data.moves ?? [];
    this.statusState = data.statusState ?? NO_STATUS;
    this.baseName = data.baseName ?? data.name;
    this.isMega = data.isMega ?? false;
    this.statStages = data.statStages ? { ...data.statStages } : zeroStatStages();
    this.isSeeded = data.isSeeded ?? false;
    this.tauntTurnsLeft = data.tauntTurnsLeft ?? 0;
    this.drowsyUntilTurn = data.drowsyUntilTurn ?? null;
    this.substituteHP = data.substituteHP ?? 0;
    this.weightKg = data.weightKg ?? 0;
    this.intendsToAttackThisTurn = data.intendsToAttackThisTurn ?? false;
    this.forcedOut = data.forcedOut ?? false;
    this.protecting = data.protecting ?? false;
    this.protectStreak = data.protectStreak ?? 0;
    this.disguiseBroken = data.disguiseBroken ?? false;
    this.proteanChanged = data.proteanChanged ?? false;
    this.lostTypes = data.lostTypes ? [...data.lostTypes] : [];
    this.lastMoveName = data.lastMoveName ?? null;
    this.hasAppeared = data.hasAppeared ?? false;
    this.encoredMoveIndex = data.encoredMoveIndex ?? null;
    this.encoredUntilTurn = data.encoredUntilTurn ?? null;
    this.confusionTurnsLeft = data.confusionTurnsLeft ?? null;
    this.chargingMoveName = data.chargingMoveName ?? null;
    this.rechargingMoveName = data.rechargingMoveName ?? null;
    this.wideOpen = data.wideOpen ?? false;
    this.form = data.form ?? 'normal';
    this.formStats = data.formStats ?? null;
    this.level = data.level ?? 50;

    this.statPoints = data.statPoints ?? {};
    this.nature = data.nature ?? null;

    if (data.stats) {
      this.stats = { ...data.stats };
    } else {
      this.stats = statPointSystem.calculateStats(
        data.baseStats,
        this.statPoints,
        this.nature,
        data.level ?? 50,
      );
    }
    this.maxHP = this.stats.HP;
    this.currentHP = data.currentHP ?? this.maxHP;
  }

  // 能力ランクを変更する。-6〜+6でクランプし、実際に変化した段階数を返す
  // （「これ以上下がらない」等のログ判定に使う）。
  // あまのじゃく(contrary)持ちは変化の向きそのものを反転させる。自分の技(リーフストーム等)にも
  // 相手からの効果(いかく等)にも同じ理屈で効くため、変化元を問わずここ一箇所で反転させる。
  modifyStatStage(stat: StatStageKey, delta: number): number {
    const effectiveDelta = this.ability === 'contrary' ? -delta : delta;
    const before = this.statStages[stat];
    const after = Math.max(STAT_STAGE_MIN, Math.min(STAT_STAGE_MAX, before + effectiveDelta));
    this.statStages[stat] = after;
    return after - before;
  }

  getStatStageMultiplier(stat: StatStageKey): number {
    const stage = this.statStages[stat];
    return stage >= 0 ? (2 + stage) / 2 : 2 / (2 - stage);
  }

  // 交代で場を離れると能力ランクはリセットされる（本編仕様）。
  resetStatStages(): void {
    this.statStages = zeroStatStages();
  }

  // フォルムチェンジ。formStats に存在するフォルムへ移行し、種族値を差し替えて
  // 実数値を再計算する。HP はフォルム間で変わらない前提（ギルガルド等）で維持する。
  // 存在しないフォルム名・formStats 未指定なら何もしない。
  setForm(form: FormName): FormChangeResult {
    if (!this.formStats) return { outcome: 'unchanged', reason: 'no-forms' };
    if (!this.formStats[form]) return { outcome: 'unchanged', reason: 'unknown-form' };
    if (this.form === form) return { outcome: 'unchanged', reason: 'same-form' };
    const from = this.form;
    this.form = form;
    const level = this.level;
    this.stats = statPointSystem.calculateStats(this.formStats[form].baseStats, this.statPoints, this.nature, level);
    return { outcome: 'changed', from, to: form };
  }

  // 状態異常の種類のみを返す派生プロパティ（statusStateが唯一の情報源）。
  get status(): StatusCondition | null {
    return statusConditionOf(this.statusState);
  }

  // currentHPから導出する（保存フィールドにすると直接代入時に同期が崩れるため）。
  get isFainted(): boolean {
    return this.currentHP <= 0;
  }

  static calculateStats(
    baseStats: BaseStats,
    level: number,
    statPoints: StatPointsInput = {},
    nature: NatureInput = null,
  ): Stats {
    return statPointSystem.calculateStats(baseStats, statPoints, nature, level);
  }

  takeDamage(damage: number, engine?: BattleEngine): void {
    let effectiveDamage = damage;
    if (engine) {
      const data = { defender: this, damage, engine };
      engine.events.emit('apply-damage', data);
      effectiveDamage = data.damage;
    }
    this.currentHP = Math.max(0, this.currentHP - effectiveDamage);
  }

  heal(amount: number): void {
    this.currentHP = Math.min(this.maxHP, this.currentHP + amount);
  }

  // 既に別の状態異常なら重複してかからない（本編仕様）。
  applyStatus(status: StatusCondition, rng: RandomSource = SYSTEM_RANDOM): boolean {
    if (this.statusState.kind !== 'none') return false;
    this.statusState = createStatusState(status, rng);
    return true;
  }

  // ねむる: turns 回の行動を眠って過ごす状態にする（ねむるは2回）。
  // applyStatus はランダムな回数になるため、ねむる専用に固定値で入れる。
  applySleep(turns: number): void {
    this.statusState = { kind: 'sleep', turnsLeft: turns };
  }

  removeStatus(): void {
    this.statusState = NO_STATUS;
  }

  // さいきのいのり等でひんしから復活させる。HPを指定量まで戻し、状態異常と
  // 揮発性の状態（能力ランク・身代わり・ねむけ・アンコール・ちょうはつ等）を初期化する。
  // PPは復活では回復しない（本編の回復量はHPのみ）。
  revive(hp: number): void {
    this.currentHP = Math.max(1, Math.min(this.maxHP, hp));
    this.removeStatus();
    this.statStages = zeroStatStages();
    this.substituteHP = 0;
    this.isSeeded = false;
    this.tauntTurnsLeft = 0;
    this.drowsyUntilTurn = null;
    this.encoredMoveIndex = null;
    this.encoredUntilTurn = null;
    this.protecting = false;
    this.protectStreak = 0;
    this.forcedOut = false;
    this.charged = false;
    this.flashFireActive = false;
    this.proteanChanged = false;
    this.resetConfusion();
    this.resetCharging();
    this.wideOpen = false;
  }

  // 交代で場を離れると猛毒の経過ターン数はリセットされる（本編仕様）。
  // ※猛毒状態自体は交代しても治らないため、状態異常そのものは維持する。
  resetToxicCounter(): void {
    if (this.statusState.kind !== 'badly-poisoned') return;
    this.statusState = { kind: 'badly-poisoned', elapsedTurns: 0 };
  }

  // 猛毒の経過ターンを1進める（上限まで）。進めた後の経過ターン数を返す。
  // 猛毒でなければ何もせず0を返す。
  advanceToxicCounter(maxElapsedTurns: number): number {
    if (this.statusState.kind !== 'badly-poisoned') return 0;
    const elapsedTurns = Math.min(this.statusState.elapsedTurns + 1, maxElapsedTurns);
    this.statusState = { kind: 'badly-poisoned', elapsedTurns };
    return elapsedTurns;
  }

  // 眠ったまま動こうとする。まだ起きないなら残りの回数を1減らして true、目を覚ましたら false を返す。
  spendSleepAction(): boolean {
    if (this.statusState.kind !== 'sleep') return false;
    if (this.statusState.turnsLeft <= 0) {
      this.removeStatus();
      return false;
    }
    this.statusState = { kind: 'sleep', turnsLeft: this.statusState.turnsLeft - 1 };
    return true;
  }

  // こおって動けなかった回数を1増やす。
  countFrozenAction(): void {
    if (this.statusState.kind !== 'freeze') return;
    this.statusState = { kind: 'freeze', failedActions: this.statusState.failedActions + 1 };
  }

  // やどりぎのタネは（能力ランクと違い）交代すると状態自体が解除される揮発性の状態。
  resetSeeded(): void {
    this.isSeeded = false;
  }

  // あくび（ねむけ）: 指定ターンの終了時にねむりになる。交代で解除。
  get isDrowsy(): boolean {
    return this.drowsyUntilTurn !== null;
  }

  applyDrowsy(untilTurn: number): void {
    this.drowsyUntilTurn = untilTurn;
  }

  resetDrowsy(): void {
    this.drowsyUntilTurn = null;
  }

  // ほえる・ドラゴンテール: 強制交代の印を消す（交代を実行した側が呼ぶ）。
  resetForcedOut(): void {
    this.forcedOut = false;
  }

  // まもる: 防護状態と連続使用のカウントを解除する。
  resetProtect(): void {
    this.protecting = false;
    this.protectStreak = 0;
  }

  // みがわり: 交代で場を離れると消える（本編仕様）。
  resetSubstitute(): void {
    this.substituteHP = 0;
  }

  // アンコール: 直前に使った技を記録する（技を実行したときに BattleEngine が呼ぶ）。
  recordLastMove(moveName: string | null): void {
    this.lastMoveName = moveName;
  }

  // アンコール: 相手の直前に使った技を untilTurn のターン終了まで固定する。
  get isEncored(): boolean {
    return this.encoredMoveIndex !== null;
  }

  applyEncore(moveIndex: number, untilTurn: number): void {
    this.encoredMoveIndex = moveIndex;
    this.encoredUntilTurn = untilTurn;
  }

  // 交代で場を離れるとアンコールは解除される（本編仕様）。
  resetEncore(): void {
    this.encoredMoveIndex = null;
    this.encoredUntilTurn = null;
  }

  get isConfused(): boolean {
    return this.confusionTurnsLeft !== null;
  }

  applyConfusion(turns: number): void {
    this.confusionTurnsLeft = turns;
  }

  // 交代で場を離れるとこんらんは治る（本編仕様）。
  resetConfusion(): void {
    this.confusionTurnsLeft = null;
  }

  // 溜め技: 溜めている技のインデックス。溜めていなければ null。
  // 名前で引くのは、先読みが相手の技構成を候補セットに差し替えることがあるため（その技が無ければ溜めていない扱い）。
  // 反動で動けないターン（はかいこうせん）も同じ扱いで、その技を選ぶしかない（選んでも動けない）。
  get chargingMoveIndex(): number | null {
    const name = this.chargingMoveName ?? this.rechargingMoveName;
    if (name === null) return null;
    const index = this.moves.findIndex((move) => move.name === name);
    return index < 0 ? null : index;
  }

  resetCharging(): void {
    this.chargingMoveName = null;
    this.rechargingMoveName = null;
  }

  // ちょうはつ: 変化技を使えない状態。交代で解除。
  get isTaunted(): boolean {
    return this.tauntTurnsLeft > 0;
  }

  applyTaunt(turns: number): void {
    this.tauntTurnsLeft = turns;
  }

  // 交代で場を離れると挑発状態は解除される（本編仕様）。
  resetTaunt(): void {
    this.tauntTurnsLeft = 0;
  }

  canUseMove(moveIndex: number): boolean {
    // 溜め技: 溜めている間は、その技しか出せない。
    if (this.chargingMoveIndex !== null) return this.chargingMoveIndex === moveIndex;
    // ちょうはつ: 変化技は選べない。メンタルハーブが残っていれば解除して出せるので選べる。
    const move = this.moves[moveIndex];
    if (this.isTaunted && move?.category === 'status' && !(this.item === 'mental-herb' && !this.itemUsed)) {
      return false;
    }
    // アンコール: 固定された技以外は選べない（交代は選べる）。
    if (this.encoredMoveIndex !== null && this.encoredMoveIndex !== moveIndex) {
      return false;
    }
    if (this.lockedMove !== null && this.lockedMove !== moveIndex) {
      return false;
    }
    return true;
  }

  lockMove(moveIndex: number): void {
    if (this.item === 'choice-scarf' || this.item === 'choice-band' || this.item === 'choice-specs') {
      this.lockedMove = moveIndex;
    }
  }

  resetLockedMove(): void {
    this.lockedMove = null;
  }
}
