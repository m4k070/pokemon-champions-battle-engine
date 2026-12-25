import { BattleEngine } from './battle-engine.js';
import type { RandomSource } from './rng.js';
import { SeededRandom } from './rng.js';
import { MegaEvolutionSystem } from './rules/mega-evolution.js';
import { isDamageMove, needsLivingTarget } from './move.js';
import { getAbilityDefinition } from './rules/abilities/registry.js';
import { createStruggleMove } from './move.js';
import type { Pokemon } from './pokemon.js';
import { shallowClonePokemon } from './pokemon.js';
import { applyEstimatedStats, defaultBelief } from './ai/opponent-belief.js';
import type { Belief, OpponentStatsEstimate } from './ai/opponent-belief.js';
import { STAT_STAGE_KEYS } from './types.js';
import type { BattleAgent, BattleContext, AgentDecision } from './ai/battle-agent.js';
import { snapshotBattle, restoreBattle } from './battle-snapshot.js';
import type { BattleSnapshot, KnownInfoSnapshot, ObservedDamage, PendingTurn } from './battle-snapshot.js';
import { isDamageResult, shouldPivotAfterMove } from './use-move-result.js';

export interface TurnReasoning {
  turn: number;
  side: 0 | 1;
  pokemonName: string;
  reasoning?: string;
}

export interface BattleResult {
  winner: 0 | 1 | null; // nullは引き分け（maxTurns到達）
  turns: number;
  log: string;
  reasoningLog: TurnReasoning[];
}

function sideKey(side: 0 | 1): 'playerA' | 'playerB' {
  return side === 0 ? 'playerA' : 'playerB';
}

function buildContext(
  engine: BattleEngine,
  side: 0 | 1,
  self: Pokemon,
  selfTeam: Pokemon[],
  opponent: Pokemon,
  opponentTeam: Pokemon[],
  canMegaEvolve: boolean,
  mustSwitch: boolean
): BattleContext {
  return {
    turn: engine.turn,
    self,
    selfTeam,
    opponent,
    opponentTeam,
    canMegaEvolve,
    mustSwitch,
    field: {
      weather: engine.weather,
      weatherTurnsLeft: engine.weatherTurnsLeft,
      terrain: engine.field.terrain,
      terrainTurnsLeft: engine.field.terrainTurnsLeft,
      trickRoom: engine.trickRoom,
      trickRoomTurnsLeft: engine.trickRoomTurnsLeft,
      stealthRock: {
        self: engine.field.stealthRock[sideKey(side)],
        opponent: engine.field.stealthRock[sideKey(side === 0 ? 1 : 0)],
      },
      spikes: {
        self: engine.field.spikes[sideKey(side)],
        opponent: engine.field.spikes[sideKey(side === 0 ? 1 : 0)],
      },
      toxicSpikes: {
        self: engine.field.toxicSpikes[sideKey(side)],
        opponent: engine.field.toxicSpikes[sideKey(side === 0 ? 1 : 0)],
      },
    },
    recentLog: engine.log,
  };
}

function isTeamWiped(team: Pokemon[]): boolean {
  return team.every((p) => p.isFainted);
}

// 不完全情報モード: 相手の技・持ち物・特性は「使われたもの」だけ見える。
// 実戦の読み合い（型の特定・技の記憶）を再現するためのモード。
export type InformationLevel = 'full' | 'partial';

export interface StartSessionOptions {
  leadA?: Pokemon;
  leadB?: Pokemon;
  engine?: BattleEngine;
  megaEvolutionSystem?: MegaEvolutionSystem;
  // 乱数の供給源。engine を渡さないときに engine 側へ引き継ぐ（seed 固定の入口）。
  rng?: RandomSource;
  // 既定は 'full'（これまでの挙動）。'partial' で相手の未公開情報を伏せる。
  information?: InformationLevel;
  // 'partial' のとき相手の能力値をどう見せるか。既定 'exact'（実際の値。実戦では見えない）。
  opponentStats?: OpponentStatsEstimate;
  // 側ごとの相手の型の信念（[A から見た B, B から見た A]）。省略した側は既定の信念（defaultBelief）。
  // 相手の構築そのものを含まない信念を渡すと、カタログの構築どうしの対戦でも型の漏れが無くなる。
  beliefs?: [Belief | undefined, Belief | undefined];
}

// 1ターンずつ進められるバトルの実行単位。snapshot()/restore()/fork()により
// undo・redo・分岐探索（同じ局面から異なる行動を試す）に対応する。
// 「行動を決める」（BattleAgent）と「行動を適用する」（このクラス）を分離しているため、
// LLMや人間が選んだ行動をそのままapplyTurn/applyForcedSwitchに渡すこともできる。
export class BattleSession {
  engine: BattleEngine;
  teamA: Pokemon[];
  teamB: Pokemon[];
  activeA: Pokemon;
  activeB: Pokemon;
  megaEvolutionSystem: MegaEvolutionSystem;
  private megaUsed: [boolean, boolean] = [false, false];
  // 不完全情報モード用の「見えた情報」。viewer → (相手ポケモン → 見えた技index / 持ち物 / 特性)。
  readonly information: InformationLevel;
  // 'partial' のときの相手の能力値の見せ方（StartSessionOptions.opponentStats）。fork に引き継ぐ。
  opponentStats: OpponentStatsEstimate = 'exact';
  // 側ごとの相手の型の信念（StartSessionOptions.beliefs）。fork に引き継ぐ。
  beliefs: [Belief | undefined, Belief | undefined] = [undefined, undefined];
  private knownMoves: [Map<Pokemon, Set<number>>, Map<Pokemon, Set<number>>] = [new Map<Pokemon, Set<number>>(), new Map<Pokemon, Set<number>>()];
  private knownItems: [Set<Pokemon>, Set<Pokemon>] = [new Set(), new Set()];
  private knownAbilities: [Set<Pokemon>, Set<Pokemon>] = [new Set(), new Set()];
  reasoningLog: TurnReasoning[] = [];
  // 両者に見えたダメージの記録（ObservedDamage）。
  observedDamage: ObservedDamage[] = [];
  private turnBegun = false;
  // 技の実行途中でpivot技の交代先入力を待つために、ターンの進行状態をここに保持する。
  // nullならターンの技フェーズは実行中でない（=未開始または完了済み）。
  private pendingTurn: PendingTurn | null = null;

  private constructor(
    engine: BattleEngine,
    teamA: Pokemon[],
    teamB: Pokemon[],
    activeA: Pokemon,
    activeB: Pokemon,
    megaEvolutionSystem: MegaEvolutionSystem,
    information: InformationLevel = 'full'
  ) {
    this.information = information;
    this.engine = engine;
    this.teamA = teamA;
    this.teamB = teamB;
    this.activeA = activeA;
    this.activeB = activeB;
    this.megaEvolutionSystem = megaEvolutionSystem;

    // おみとおしは先発でも発動する（相手の持ち物がわかる）。
    if (activeA.ability === 'frisk' && activeB) this.knownItems[0].add(activeB);
    if (activeB && activeB.ability === 'frisk') this.knownItems[1].add(activeA);
  }

  static async start(teamA: Pokemon[], teamB: Pokemon[], options: StartSessionOptions = {}): Promise<BattleSession> {
    const engine = options.engine
      ?? new BattleEngine(options.rng === undefined ? {} : { rng: options.rng });
    const megaEvolutionSystem = options.megaEvolutionSystem ?? new MegaEvolutionSystem();
    // 味方の状態を見る特性（フラワーヴェール・そうだいしょう）のためにチームを登録する。
    engine.registerTeams(teamA, teamB);
    const leadA = options.leadA ?? teamA[0];
    const leadB = options.leadB ?? teamB[0];

    engine.setActivePokemon(0, leadA);
    engine.setActivePokemon(1, leadB);

    // 天候変化特性などのswitch-in効果は、すばやさが遅い側が後に発動して上書きする仕様のため、
    // 速い順に(=遅い方を最後に)switchInする。
    const order = engine.orderBySpeed([
      { side: 0 as const, pokemon: leadA, team: teamA },
      { side: 1 as const, pokemon: leadB, team: teamB },
    ]);
    for (const entry of order) {
      engine.switchIn(entry.pokemon, entry.team, entry.side);
    }

    const session = new BattleSession(engine, teamA, teamB, leadA, leadB, megaEvolutionSystem, options.information ?? 'full');
    session.opponentStats = options.opponentStats ?? 'exact';
    session.beliefs = options.beliefs ? [...options.beliefs] : [undefined, undefined];
    return session;
  }

  static fromSnapshot(
    snapshot: BattleSnapshot,
    megaEvolutionSystem: MegaEvolutionSystem = new MegaEvolutionSystem(),
    information: InformationLevel = 'full',
  ): BattleSession {
    const { engine, teamA, teamB, activeA, activeB } = restoreBattle(snapshot);
    const session = new BattleSession(engine, teamA, teamB, activeA, activeB, megaEvolutionSystem, information);
    session.restoreSessionState(snapshot);
    return session;
  }

  snapshot(): BattleSnapshot {
    return {
      ...snapshotBattle(this.engine, this.teamA, this.teamB, this.activeA, this.activeB),
      session: {
        turnBegun: this.turnBegun,
        pendingTurn: this.pendingTurn === null ? null : structuredClone(this.pendingTurn),
        megaUsed: [...this.megaUsed],
        known: [this.snapshotKnown(0), this.snapshotKnown(1)],
        observedDamage: this.observedDamage.map((entry) => ({ ...entry })),
      },
    };
  }

  // viewer から見えている相手チームの情報を、相手チームの添字で書き出す。
  private snapshotKnown(viewer: 0 | 1): KnownInfoSnapshot {
    const team = viewer === 0 ? this.teamB : this.teamA;
    const indexOf = (pokemon: Pokemon) => team.indexOf(pokemon);
    return {
      moves: [...this.knownMoves[viewer].entries()]
        .filter(([pokemon]) => indexOf(pokemon) >= 0)
        .map(([pokemon, moves]) => ({ index: indexOf(pokemon), moveIndices: [...moves] })),
      items: [...this.knownItems[viewer]].map(indexOf).filter((index) => index >= 0),
      abilities: [...this.knownAbilities[viewer]].map(indexOf).filter((index) => index >= 0),
    };
  }

  // 現在の状態にsnapshotを反映する（undo/redoの実体）。
  restore(snapshot: BattleSnapshot): void {
    const { engine, teamA, teamB, activeA, activeB } = restoreBattle(snapshot);
    this.engine = engine;
    this.teamA = teamA;
    this.teamB = teamB;
    this.activeA = activeA;
    this.activeB = activeB;
    this.restoreSessionState(snapshot);
  }

  // ターン進行状態(beginTurn済みか・技フェーズの途中か)はBattleSnapshot.sessionに載る。
  // sessionを持たない古いスナップショットは「ターン境界」として復元する。
  private restoreSessionState(snapshot: BattleSnapshot): void {
    this.turnBegun = snapshot.session?.turnBegun ?? false;
    const pendingTurn = snapshot.session?.pendingTurn ?? null;
    this.pendingTurn = pendingTurn === null ? null : structuredClone(pendingTurn);
    this.megaUsed = [...(snapshot.session?.megaUsed ?? [false, false])];
    this.observedDamage = (snapshot.session?.observedDamage ?? []).map((entry) => ({ ...entry }));
    // 見えた情報は Pokemon の実体に紐づくので、復元した実体へ付け直す。
    for (const viewer of [0, 1] as const) {
      const known = snapshot.session?.known?.[viewer];
      const team = viewer === 0 ? this.teamB : this.teamA;
      this.knownMoves[viewer] = new Map();
      this.knownItems[viewer] = new Set();
      this.knownAbilities[viewer] = new Set();
      if (known === undefined) continue;
      for (const entry of known.moves) {
        const pokemon = team[entry.index];
        if (pokemon !== undefined) this.knownMoves[viewer].set(pokemon, new Set(entry.moveIndices));
      }
      for (const index of known.items) if (team[index] !== undefined) this.knownItems[viewer].add(team[index]);
      for (const index of known.abilities) if (team[index] !== undefined) this.knownAbilities[viewer].add(team[index]);
    }
  }

  // 現在の状態から独立した別セッションを作る（分岐探索用）。
  // snapshot() は値を書き出した新しいデータで、fromSnapshot がそこから実体を作り直すので、参照を共有しない
  // （間に structuredClone を挟むと、探索の時間の1割を占めていた）。
  // 情報レベルは引き継ぐ（'partial' の対戦で fork が 'full' になると、探索が相手の
  // 伏せ情報を見てしまう＝実戦ではできない推論になる）。
  // 既定では乱数の状態も複製するので、同じ行動なら本番と同じ結果（急所・命中・ダメージの乱数）になる。
  // 探索で本番の乱数を覗かないようにするには rngSeed を渡し、複製側だけ乱数を引き直す。
  fork(options: { rngSeed?: number } = {}): BattleSession {
    const session = BattleSession.fromSnapshot(
      this.snapshot(),
      this.megaEvolutionSystem,
      this.information,
    );
    session.reasoningLog = [...this.reasoningLog];
    session.opponentStats = this.opponentStats;
    session.beliefs = [...this.beliefs];
    if (options.rngSeed !== undefined) session.engine.rng = new SeededRandom(options.rngSeed);
    return session;
  }

  isFinished(): boolean {
    return isTeamWiped(this.teamA) || isTeamWiped(this.teamB);
  }

  winner(): 0 | 1 | null {
    if (isTeamWiped(this.teamA)) return 1;
    if (isTeamWiped(this.teamB)) return 0;
    return null;
  }

  needsForcedSwitch(side: 0 | 1): boolean {
    const active = side === 0 ? this.activeA : this.activeB;
    return active.isFainted && !this.isFinished();
  }

  // pivot技を使った側が、攻撃後の交代先の入力を待っている状態か。
  needsPivotSwitch(side: 0 | 1): boolean {
    return this.pendingPivotSide() === side;
  }

  // 入力待ちの側（いなければnull）。呼び出し側がループを回すために使う。
  pendingPivotSide(): 0 | 1 | null {
    const pending = this.pendingTurn;
    if (pending === null || pending.phase !== 'awaiting-pivot-switch') return null;
    return pending.pivotSide;
  }

  // 技フェーズが完了しているか。falseの間はendTurn()を呼べない。
  isTurnComplete(): boolean {
    return this.pendingTurn === null;
  }

  canMegaEvolve(side: 0 | 1): boolean {
    if (this.megaUsed[side]) return false;
    return this.megaEvolutionSystem.canMegaEvolve(side === 0 ? this.activeA : this.activeB);
  }

  getContext(side: 0 | 1): BattleContext {
    const canMegaEvolve = this.canMegaEvolve(side);
    // 瀕死交代とpivot交代はどちらも「技を選べず交代先だけを選ぶ場面」なので同じフラグに集約する。
    const mustSwitch = this.needsForcedSwitch(side) || this.needsPivotSwitch(side);

    const opponent = side === 0 ? this.activeB : this.activeA;
    const opponentTeam = side === 0 ? this.teamB : this.teamA;
    const self = side === 0 ? this.activeA : this.activeB;
    const selfTeam = side === 0 ? this.teamA : this.teamB;

    // 場の相手とチーム内の同じ個体は、同じ複製を指すようにする（full モードと同じく参照で突き合わせられる）。
    const redactedTeam = opponentTeam.map((pokemon) => this.redact(side, pokemon));
    const activeIndex = opponentTeam.indexOf(opponent);
    const context = buildContext(
      this.engine,
      side,
      self,
      selfTeam,
      activeIndex >= 0 ? redactedTeam[activeIndex] : this.redact(side, opponent),
      redactedTeam,
      canMegaEvolve,
      mustSwitch,
    );
    // 分岐探索（1手先読み）用。局面の複製はエージェント側で行う。
    context.side = side;
    context.session = this;
    context.belief = this.beliefOf(side);
    return context;
  }

  // viewer から見た相手の型の信念。
  beliefOf(viewer: 0 | 1): Belief {
    return this.beliefs[viewer] ?? defaultBelief();
  }

  // 相手の情報を「見えている分だけ」に絞る。full モードでは素通し。
  // 見えないもの: 技（使われるまで）、持ち物、特性（メガシンカ等で判明するまで）。
  private redact(viewer: 0 | 1, pokemon: Pokemon): Pokemon {
    if (this.information === 'full') return pokemon;

    const revealedMoves = this.knownMoves[viewer].get(pokemon) ?? new Set<number>();
    const clone = shallowClonePokemon(pokemon);
    clone.moves = pokemon.moves.filter((_, index) => revealedMoves.has(index));
    clone.item = this.knownItems[viewer].has(pokemon) ? pokemon.item : null;
    // 特性は「外から見えた挙動があったか」で公開する（いかくの発動・技の無効化・軽減など）。
    clone.ability = this.knownAbilities[viewer].has(pokemon) || pokemon.abilityRevealed
      ? pokemon.ability
      : 'none';
    // 能力値は実戦では見えない（見えるのは HP の割合）。見積もりで置き換える。
    applyEstimatedStats(clone, this.opponentStats, this.beliefOf(viewer));
    return clone;
  }

  // 実際に出た技を相手に開示する。選んだだけで出なかった技（ねむり・ひるみ・まひ・先に倒れた）は見えない。
  private revealMove(viewer: 0 | 1, actor: Pokemon, moveIndex: number): void {
    if (this.information === 'full' || moveIndex < 0) return;
    let revealed = this.knownMoves[viewer].get(actor);
    if (!revealed) {
      revealed = new Set<number>();
      this.knownMoves[viewer].set(actor, revealed);
    }
    revealed.add(moveIndex);
  }

  // メガシンカは場で見えるので、持ち物（メガストーン）と特性が相手に判明する。
  private revealMegaEvolution(viewer: 0 | 1, actor: Pokemon): void {
    if (this.information === 'full') return;
    this.knownItems[viewer].add(actor);
    this.knownAbilities[viewer].add(actor);
  }

  // 技のダメージのうち両者に見えたもの（HP の減った割合・急所・相性）を記録する。みがわりが受けた分は HP に表れないので記録しない。
  private recordObservedDamage(
    side: 0 | 1,
    attacker: Pokemon,
    defender: Pokemon,
    move: Pokemon['moves'][number],
    effectiveness: number,
    hpBefore: number,
    logStart: number,
    stagesBefore: { attack: number; defense: number },
    defenderWideOpen: boolean,
  ): void {
    if (move.category === 'status') return;
    const attackerTeam = side === 0 ? this.teamA : this.teamB;
    const defenderTeam = side === 0 ? this.teamB : this.teamA;
    const hpAfter = defender.maxHP === 0 ? 0 : defender.currentHP / defender.maxHP;
    this.observedDamage.push({
      turn: this.engine.turn,
      attackerSide: side,
      attackerIndex: attackerTeam.indexOf(attacker),
      defenderIndex: defenderTeam.indexOf(defender),
      move: move.name,
      moveType: move.type,
      category: move.category,
      power: move.power,
      effectiveness,
      hpBefore,
      fraction: Math.max(0, hpBefore - hpAfter),
      critical: this.engine.log.slice(logStart).some((line) => line.includes('急所に当たった')),
      knockedOut: defender.isFainted,
      attackStage: stagesBefore.attack,
      defenseStage: stagesBefore.defense,
      ...(defenderWideOpen ? { defenderWideOpen } : {}),
    });
  }

  // ターン開始処理（天候・トリックルームの残りターン消費）。1ターンにつき1回だけ効く。
  beginTurn(): void {
    if (this.turnBegun) return;
    this.engine.startTurn();
    this.turnBegun = true;
  }

  applyForcedSwitch(side: 0 | 1, decision: AgentDecision): void {
    if (!this.needsForcedSwitch(side)) {
      throw new Error(`side=${side}は強制交代が不要です`);
    }
    if (decision.action.type !== 'switch') {
      throw new Error(`side=${side}は強制交代が必要ですが、switch以外の行動が渡されました: ${JSON.stringify(decision.action)}`);
    }

    const team = side === 0 ? this.teamA : this.teamB;
    const fainted = side === 0 ? this.activeA : this.activeB;
    const replacement = this.requireSwitchTarget(side, decision.action.pokemonIndex, '強制交代');

    this.reasoningLog.push({ turn: this.engine.turn, side, pokemonName: fainted.name, reasoning: decision.reasoning });
    this.switchTo(side, replacement, team);
  }

  // 交代先が使えるかを調べる。使えなければ理由を返す（存在しない・瀕死・盤上と同じ）。
  private checkSwitchTarget(
    side: 0 | 1,
    pokemonIndex: number,
    label: string
  ): { pokemon: Pokemon } | { pokemon: null; reason: string } {
    const team = side === 0 ? this.teamA : this.teamB;
    const active = side === 0 ? this.activeA : this.activeB;
    const replacement = team[pokemonIndex];

    if (!replacement || replacement.isFainted) {
      return { pokemon: null, reason: `side=${side}の${label}先が不正です: index=${pokemonIndex}` };
    }
    if (replacement === active) {
      return { pokemon: null, reason: `side=${side}の${label}先が盤上の${active.name}と同じです` };
    }
    return { pokemon: replacement };
  }

  // 通常交代の交代先を探す。不正ならログに残して null を返し、そのターンの交代を見送る。
  private findSwitchTarget(side: 0 | 1, pokemonIndex: number): Pokemon | null {
    const checked = this.checkSwitchTarget(side, pokemonIndex, '通常交代');
    if (checked.pokemon === null) {
      this.engine.log.push(checked.reason);
      return null;
    }
    return checked.pokemon;
  }

  // 強制交代・pivot交代の交代先を取得する。
  // 交代しないという選択肢がない場面なので、不正なら続行できずスローする。
  private requireSwitchTarget(side: 0 | 1, pokemonIndex: number, label: string): Pokemon {
    const checked = this.checkSwitchTarget(side, pokemonIndex, label);
    if (checked.pokemon === null) {
      throw new Error(checked.reason);
    }
    return checked.pokemon;
  }

  // かげふみによる交代阻止の判定。通常交代（applyTurn内のswitch）でのみ呼ばれる。
  // - 相手（場に残る側）が shadow-tag 持ち
  // - 相手も同時に交代する場合は場を離れるため発動しない（両者交代は成立）
  // - 交代先がゴーストタイプなら無効（かげふみはゴーストに効かない）
  // - 瀕死交代（applyForcedSwitch）・pivot交代はこの経路を通らないため防げない
  private isBlockedByShadowTag(side: 0 | 1, replacement: Pokemon, opponentAction: AgentDecision['action']): boolean {
    const opponent = side === 0 ? this.activeB : this.activeA;
    if (!opponent || opponent.isFainted) return false;
    if (opponent.ability !== 'shadow-tag') return false;
    if (opponentAction.type === 'switch') return false; // 両者交代なら阻止しない
    if (replacement.types.includes('ghost')) return false;
    // きれいなぬけがら: かげふみ・ありじごく等の交代阻止を無視できる。
    if (replacement.item === 'shed-shell') return false;
    return true;
  }

  // 場を離れるポケモンの状態をリセットしてから交代先を場に出す。
  // 通常交代・強制交代・pivot技による交代のすべてがこの一箇所を通る。
  private switchTo(side: 0 | 1, replacement: Pokemon, team: Pokemon[]): void {
    const outgoing = side === 0 ? this.activeA : this.activeB;
    outgoing.resetStatStages(); // 能力ランクは場を離れるとリセットされる
    outgoing.resetToxicCounter(); // 猛毒の経過ターン数も場を離れるとリセットされる
    outgoing.resetSeeded(); // やどりぎのタネも場を離れると解除される
    outgoing.resetLockedMove(); // こだわり系の技固定も場を離れると解除される
    outgoing.resetTaunt(); // ちょうはつも場を離れると解除される
    outgoing.resetDrowsy(); // あくびのねむけも場を離れると解除される
    outgoing.resetEncore(); // アンコールも場を離れると解除される
    outgoing.resetConfusion(); // こんらんも場を離れると治る
    outgoing.resetCharging(); // 溜め技の溜めも場を離れると失われる
    outgoing.wideOpen = false; // きょけんとつげきの無防備も場を離れると解ける
    // ばけのかわは場を離れても戻らない（バトル中1回きり。第8世代以降）。リセットしない。
    outgoing.resetSubstitute(); // みがわりは場を離れると消える
    outgoing.resetProtect(); // まもるの連続使用のカウントも場を離れると切れる
    outgoing.recordLastMove(null); // 直前の技（アンコールの対象）も場を離れると消える

    // 場を離れるときの特性フック（さいせいりょく等）。
    const ability = getAbilityDefinition(outgoing.ability);
    ability?.onSwitchOut?.({ pokemon: outgoing, engine: this.engine });

    this.engine.setActivePokemon(side, replacement);
    const switched = this.engine.switchIn(replacement, team, side);

    if (side === 0) this.activeA = switched;
    else this.activeB = switched;

    // おみとおし: 場に出たとき相手の持ち物がわかる（判明として記録する）。
    if (switched.ability === 'frisk') {
      const opponent = this.engine.getOpponent(switched);
      if (opponent) {
        this.knownItems[side].add(opponent);
        this.engine.observeAbility(switched);
        this.engine.log.push(`${switched.name}のおみとおしで${opponent.name}の持ち物がわかった`);
      }
    }
  }

  // 溜め技を溜めているポケモンは、溜めた技を撃つ以外の行動（別の技・交代・メガシンカ）を選べない。
  // getLegalActions もその手しか返さないが、別の行動を渡されても（先読みの相手の手など）ここで差し替える。
  private continueCharging(pokemon: Pokemon, action: AgentDecision['action']): AgentDecision['action'] {
    const moveIndex = pokemon.chargingMoveIndex;
    if (moveIndex === null || action.type === 'forfeit') return action;
    return { type: 'move', moveIndex, target: 0 };
  }

  // 両陣営が同時に選んだ行動を適用する。交代は(switch-in効果の上書き順を除き)
  // 移動より先に解決し、技はその場に出ている側のcalculateSpeed順（トリックルーム込み、
  // 同速はランダム）に実行する。
  applyTurn(decisionA: AgentDecision, decisionB: AgentDecision): void {
    if (!this.turnBegun) {
      throw new Error('beginTurn()を先に呼んでください');
    }
    if (this.needsForcedSwitch(0) || this.needsForcedSwitch(1)) {
      throw new Error('瀕死のポケモンが残っています。applyForcedSwitchを先に呼んでください');
    }

    this.reasoningLog.push({ turn: this.engine.turn, side: 0, pokemonName: this.activeA.name, reasoning: decisionA.reasoning });
    this.reasoningLog.push({ turn: this.engine.turn, side: 1, pokemonName: this.activeB.name, reasoning: decisionB.reasoning });

    const actionA = this.continueCharging(this.activeA, decisionA.action);
    const actionB = this.continueCharging(this.activeB, decisionB.action);

    // forfeit 処理: 降参した側は行動しない（ログのみ）
    if (actionA.type === 'forfeit') {
      this.engine.log.push(`${this.activeA.name}のチームは降参した！`);
    }
    if (actionB.type === 'forfeit') {
      this.engine.log.push(`${this.activeB.name}のチームは降参した！`);
    }

    // 両者が同時に交代する場合も、天候変化特性などのswitch-in効果はすばやさが遅い側が
    // 後に発動して上書きする仕様のため、速い順(=遅い方を最後に)switchInする。
    const switchEntries: { side: 0 | 1; pokemon: Pokemon; team: Pokemon[] }[] = [];
    if (actionA.type === 'switch') {
      const switchTargetA = this.findSwitchTarget(0, actionA.pokemonIndex);
      if (switchTargetA && this.isBlockedByShadowTag(0, switchTargetA, actionB)) {
        this.engine.log.push(`${this.activeB.name}のかげふみで交代できない！`);
      } else if (switchTargetA) {
        switchEntries.push({ side: 0, pokemon: switchTargetA, team: this.teamA });
      }
    }
    if (actionB.type === 'switch') {
      const switchTargetB = this.findSwitchTarget(1, actionB.pokemonIndex);
      if (switchTargetB && this.isBlockedByShadowTag(1, switchTargetB, actionA)) {
        this.engine.log.push(`${this.activeA.name}のかげふみで交代できない！`);
      } else if (switchTargetB) {
        switchEntries.push({ side: 1, pokemon: switchTargetB, team: this.teamB });
      }
    }
    for (const entry of this.engine.orderBySpeed(switchEntries)) {
      this.switchTo(entry.side, entry.pokemon, entry.team);
    }

    // メガシンカは技の選択と同時に宣言される「無償の行動」。ダメージ計算前、
    // かつすばやさ比較(素早さが変わりうる)より前に解決する。1バトル1回まで。
    if (actionA.type === 'move' && actionA.megaEvolve && this.canMegaEvolve(0)) {
      this.megaEvolutionSystem.megaEvolve(this.activeA);
      this.megaUsed[0] = true;
      this.engine.log.push(`${this.activeA.name}はメガシンカした！`);
      this.revealMegaEvolution(1, this.activeA);
      // メガシンカは実質的な場への再登場: 新特性の onSwitchIn（いかく・天候変化等）を発動する。
      // ステータス変化・状態異常などは megaEvolve 内で引き継がれる（リセットしない）。
      this.engine.events.emit('switch-in', { pokemon: this.activeA, team: this.teamA, engine: this.engine });
    }
    if (actionB.type === 'move' && actionB.megaEvolve && this.canMegaEvolve(1)) {
      this.megaEvolutionSystem.megaEvolve(this.activeB);
      this.megaUsed[1] = true;
      this.engine.log.push(`${this.activeB.name}はメガシンカした！`);
      this.revealMegaEvolution(0, this.activeB);
      // 同上: 新特性の onSwitchIn を発動する
      this.engine.events.emit('switch-in', { pokemon: this.activeB, team: this.teamB, engine: this.engine });
    }

    const attackers: { side: 0 | 1; pokemon: Pokemon; priority: number }[] = [];
    if (actionA.type === 'move') {
      const moveA = this.activeA.moves[actionA.moveIndex];
      attackers.push({ side: 0, pokemon: this.activeA, priority: moveA ? this.engine.movePriority(this.activeA, moveA) : 0 });
    }
    if (actionB.type === 'move') {
      const moveB = this.activeB.moves[actionB.moveIndex];
      attackers.push({ side: 1, pokemon: this.activeB, priority: moveB ? this.engine.movePriority(this.activeB, moveB) : 0 });
    }

    // ふいうちの判定材料: そのターン攻撃技を選んでいるかを両者に記録する（本編仕様）。
    for (const [side, action] of [[0, actionA], [1, actionB]] as const) {
      const pokemon = side === 0 ? this.activeA : this.activeB;
      const chosen = action.type !== 'move'
        ? undefined
        : action.moveIndex === -1
          ? createStruggleMove()
          : pokemon.moves[action.moveIndex];
      pokemon.intendsToAttackThisTurn = chosen !== undefined && isDamageMove(chosen);
    }

    // priority 降順 → speed 降順の2段ソート（同速はランダム）
    // orderBySpeed と同じく、先にシャッフルしてから安定ソートする
    const shuffled = [...attackers];
    for (let i = shuffled.length - 1; i > 0; i--) {
      const j = Math.floor(this.engine.rng.next() * (i + 1));
      [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
    }
    const sortedAttackers = shuffled
      .sort((a, b) => {
        if (b.priority !== a.priority) return b.priority - a.priority;
        return this.engine.calculateSpeed(b.pokemon) - this.engine.calculateSpeed(a.pokemon);
      });

    this.pendingTurn = {
      phase: 'resolving-moves',
      actionA,
      actionB,
      remainingSides: sortedAttackers.map(({ side }) => side),
    };
    this.runRemainingMoves();
  }

  // 技フェーズを進める。pivot技が成立したらそこで中断して交代先の入力を待つ
  // （呼び出し側がapplyPivotSwitchで再開する）。最後まで進んだらpendingTurnをnullに戻す。
  private runRemainingMoves(): void {
    const pending = this.pendingTurn;
    // 入力待ちの間は技を進めない（applyPivotSwitch が解決してから再開する）。
    if (pending === null || pending.phase !== 'resolving-moves') return;

    // remainingSides から先頭を取り出して順に解決する。
    // pivot技で中断したときは残りが配列に残り、applyPivotSwitch からの再開で続きを処理する。
    for (
      let side = pending.remainingSides.shift();
      side !== undefined;
      side = pending.remainingSides.shift()
    ) {
      const attacker = side === 0 ? this.activeA : this.activeB;
      const defender = side === 0 ? this.activeB : this.activeA;
      if (attacker.isFainted) continue;

      const action = side === 0 ? pending.actionA : pending.actionB;
      if (action.type !== 'move') continue;

      // moveIndex = -1 はわるあがき（技のPPが尽きたとき。battle-agent の getLegalActions が返す）。
      const chosenMove = action.moveIndex === -1
        ? createStruggleMove()
        : attacker.moves[action.moveIndex];
      if (!chosenMove) {
        this.engine.log.push(`${attacker.name}のmoveIndex ${action.moveIndex}は範囲外です`);
        continue;
      }
      // 相手が先に倒れていたら、相手に向ける技は出せない。自分や場に対する技はそのまま出る（本編仕様）。
      // 溜めていた技の相手がいなくなったときは、溜めも失われる。
      if (defender.isFainted && needsLivingTarget(chosenMove)) {
        attacker.resetCharging();
        continue;
      }
      const defenderWideOpen = defender.wideOpen;
      const hpBefore = defender.maxHP === 0 ? 0 : defender.currentHP / defender.maxHP;
      const hadSubstitute = defender.substituteHP > 0;
      const logStart = this.engine.log.length;
      const physicalMove = chosenMove.category === 'physical';
      const stagesBefore = {
        attack: attacker.statStages[physicalMove ? 'ATK' : 'SPATK'],
        defense: defender.statStages[physicalMove ? 'DEF' : 'SPDEF'],
      };
      const moveLogLength = this.engine.moveLog.length;
      const result = this.engine.useMove(attacker, defender, chosenMove);
      // 技が出た（moveLog に載った）ときだけ相手に見える。
      if (this.engine.moveLog.length > moveLogLength) this.revealMove(side === 0 ? 1 : 0, attacker, action.moveIndex);
      if (isDamageResult(result) && !hadSubstitute && chosenMove.category !== 'status') {
        // 溜め不要の天候で撃った溜め技は、特攻が上がった後のランクで当たっている。
        if (chosenMove.chargesFirst) stagesBefore.attack = attacker.statStages[physicalMove ? 'ATK' : 'SPATK'];
        this.recordObservedDamage(side, attacker, defender, chosenMove, result.effectiveness, hpBefore, logStart, stagesBefore, defenderWideOpen);
      }
      // こだわり系は「技を出した時点」で固定される（外した場合も固定される）。わるあがきは固定しない。
      if (action.moveIndex >= 0) attacker.lockMove(action.moveIndex);

      // ほえる・ドラゴンテール: 相手を控えと強制交代させる（本編仕様）。
      // 控えが全員瀕死なら何も起きない。
      if (defender.forcedOut) {
        defender.resetForcedOut();
        const forcedSide = side === 0 ? 1 : 0;
        this.applyForcedOutSwitch(forcedSide);
        // 引きずり出されたポケモンはそのターン行動しない。まだ動いていなかった側の行動は取り消す
        // （残すと、交代先が元のポケモンの moveIndex で技を出してしまう）。
        const pendingIndex = pending.remainingSides.indexOf(forcedSide);
        if (pendingIndex >= 0) pending.remainingSides.splice(pendingIndex, 1);
      }

      if (this.isFinished()) break;

      // pivot技は交代先を「技の解決を見てから」選べるのが強みなので、ここで中断して入力を待つ。
      // 控えが全員瀕死なら交代しようがないため、そのまま続行する（本編仕様）。
      if (shouldPivotAfterMove(result) && this.hasAvailableBench(side)) {
        this.pendingTurn = {
          phase: 'awaiting-pivot-switch',
          actionA: pending.actionA,
          actionB: pending.actionB,
          remainingSides: pending.remainingSides,
          pivotSide: side,
        };
        return;
      }
    }

    this.pendingTurn = null;
  }

  private hasAvailableBench(side: 0 | 1): boolean {
    const team = side === 0 ? this.teamA : this.teamB;
    const active = side === 0 ? this.activeA : this.activeB;
    return team.some((pokemon) => !pokemon.isFainted && pokemon !== active);
  }

  // ほえる・ドラゴンテールによる強制交代。控えから無作為に1体を選んで繰り出す（本編仕様）。
  private applyForcedOutSwitch(side: 0 | 1): void {
    const team = side === 0 ? this.teamA : this.teamB;
    const active = side === 0 ? this.activeA : this.activeB;
    const bench = team.filter((pokemon) => pokemon !== active && !pokemon.isFainted);
    if (bench.length === 0) return;
    const picked = bench[Math.floor(this.engine.rng.next() * bench.length)];
    this.switchTo(side, picked, team);
  }

  // pivot技を使った側の交代先を適用し、ターンの残りを再開する。
  // needsPivotSwitch(side)がtrueの間だけ有効。
  applyPivotSwitch(side: 0 | 1, decision: AgentDecision): void {
    // 入力待ちであることを型として取り出す（後段で中断時の行動・残りを引き継ぐため）。
    const pending = this.pendingTurn;
    if (pending === null || pending.phase !== 'awaiting-pivot-switch' || pending.pivotSide !== side) {
      throw new Error(`side=${side}はpivot技による交代先の入力待ちではありません`);
    }
    if (decision.action.type !== 'switch') {
      throw new Error(`side=${side}はpivot交代が必要ですが、switch以外の行動が渡されました: ${JSON.stringify(decision.action)}`);
    }

    const team = side === 0 ? this.teamA : this.teamB;
    const active = side === 0 ? this.activeA : this.activeB;
    const replacement = this.requireSwitchTarget(side, decision.action.pokemonIndex, 'pivot交代');

    // バトンタッチ: 交代前に能力ランクを控えておく（switchTo が退場側をリセットするため）。
    const pivotAction = side === 0 ? pending.actionA : pending.actionB;
    const pivotMove = pivotAction.type === 'move' ? active.moves[pivotAction.moveIndex] : null;
    const carriedStages = pivotMove?.passStats ? { ...active.statStages } : null;
    // しっぽきり: 身代わりを交代先に引き継ぐ（switchTo が退場側の身代わりを消すため先に控える）。
    const carriedSubstitute = pivotMove?.shedTail ? active.substituteHP : 0;
    // バトンタッチはこんらんも引き継ぐ（本編仕様）。
    const carriedConfusion = pivotMove?.passStats ? active.confusionTurnsLeft : null;

    this.reasoningLog.push({ turn: this.engine.turn, side, pokemonName: active.name, reasoning: decision.reasoning });
    this.switchTo(side, replacement, team);

    if (carriedStages !== null) {
      const incoming = side === 0 ? this.activeA : this.activeB;
      for (const key of STAT_STAGE_KEYS) {
        incoming.statStages[key] = carriedStages[key];
      }
      this.engine.log.push(`${incoming.name}は能力変化を引き継いだ`);
    }
    if (carriedConfusion !== null) {
      const incoming = side === 0 ? this.activeA : this.activeB;
      incoming.applyConfusion(carriedConfusion);
      this.engine.log.push(`${incoming.name}はこんらんを引き継いだ`);
    }
    if (carriedSubstitute > 0) {
      const incoming = side === 0 ? this.activeA : this.activeB;
      incoming.substituteHP = carriedSubstitute;
      this.engine.log.push(`${incoming.name}は身代わりを引き継いだ`);
    }

    // 交代が済んだので、残りの技を解決できる状態へ戻す。
    this.pendingTurn = {
      phase: 'resolving-moves',
      actionA: pending.actionA,
      actionB: pending.actionB,
      remainingSides: pending.remainingSides,
    };
    this.runRemainingMoves();
  }

  // 瀕死交代を両者とも不要になるまで解決する。
  // 交代先が設置技（ステルスロック等）で瀕死になることがあり、1回では終わらない。
  // ここで打ち切ると applyTurn の「瀕死が残っている」ガードで例外になる。
  private async resolveForcedSwitches(agentA: BattleAgent, agentB: BattleAgent): Promise<void> {
    while (this.needsForcedSwitch(0) || this.needsForcedSwitch(1)) {
      if (this.needsForcedSwitch(0)) {
        this.applyForcedSwitch(0, await agentA.selectAction(this.getContext(0)));
      }
      if (this.needsForcedSwitch(1)) {
        this.applyForcedSwitch(1, await agentB.selectAction(this.getContext(1)));
      }
    }
  }

  // ターン終了処理（状態異常・天候ダメージ・持ち物）。次のbeginTurn()に備える。
  endTurn(): void {
    if (!this.isTurnComplete()) {
      throw new Error('技フェーズが完了していません。applyPivotSwitchを先に呼んでください');
    }
    this.engine.endTurn(this.teamA, this.teamB);
    this.turnBegun = false;
  }

  // beginTurn -> (必要なら強制交代) -> 両者の行動取得 -> applyTurn -> endTurn を
  // BattleAgent任せで一括実行する便利メソッド。
  async playTurn(agentA: BattleAgent, agentB: BattleAgent): Promise<void> {
    this.beginTurn();

    await this.resolveForcedSwitches(agentA, agentB);

    if (this.isFinished()) {
      this.endTurn();
      return;
    }

    const [decisionA, decisionB] = await Promise.all([
      agentA.selectAction(this.getContext(0)),
      agentB.selectAction(this.getContext(1)),
    ]);

    // 不完全情報モードでの開示（出た技・メガシンカ）は applyTurn の中で、実際に起きたときに行う。
    this.applyTurn(decisionA, decisionB);

    // pivot技は交代先を技の解決後に選ぶため、完了するまで該当エージェントに問い合わせる
    // （両者がpivot技を選ぶと1ターンに2回発生しうる）。
    let pivotSide = this.pendingPivotSide();
    while (pivotSide !== null) {
      const agent = pivotSide === 0 ? agentA : agentB;
      this.applyPivotSwitch(pivotSide, await agent.selectAction(this.getContext(pivotSide)));
      pivotSide = this.pendingPivotSide();
    }

    this.endTurn();
  }
}

// undo/redoの履歴管理。BattleSession自体はundo方針を知らないため、
// 「playTurnの前にチェックポイントを取る」という方針だけをここに切り出している。
export class BattleHistory {
  session: BattleSession;
  private past: BattleSnapshot[] = [];
  private future: BattleSnapshot[] = [];
  // 直前の checkpoint で捨てた redo 履歴（rollback で戻すため）。
  private futureBeforeCheckpoint: BattleSnapshot[] = [];

  constructor(session: BattleSession) {
    this.session = session;
  }

  canUndo(): boolean {
    return this.past.length > 0;
  }

  canRedo(): boolean {
    return this.future.length > 0;
  }

  // 現在の状態をundoスタックに積む。playTurn以外の経路（例:
  // MCPサーバーのようにクライアントが決めた行動をsessionへ直接適用する場合）で
  // 履歴管理だけを流用したいときに使う。
  checkpoint(): void {
    this.past.push(this.session.snapshot());
    this.futureBeforeCheckpoint = this.future;
    this.future = [];
  }

  // 直前の checkpoint 以降の操作を、無かったことにする（失敗した操作の巻き戻し用）。
  // undo と違って redo 履歴に積まず、checkpoint で捨てた redo 履歴も元に戻す。
  rollback(): void {
    const snapshot = this.past.pop();
    if (snapshot === undefined) throw new Error('rollbackできる履歴がありません');
    this.session.restore(snapshot);
    this.future = this.futureBeforeCheckpoint;
    this.futureBeforeCheckpoint = [];
  }

  async playTurn(agentA: BattleAgent, agentB: BattleAgent): Promise<void> {
    this.checkpoint();
    await this.session.playTurn(agentA, agentB);
  }

  undo(): void {
    if (!this.canUndo()) {
      throw new Error('undoできる履歴がありません');
    }
    this.future.push(this.session.snapshot());
    this.session.restore(this.past.pop()!);
  }

  redo(): void {
    if (!this.canRedo()) {
      throw new Error('redoできる履歴がありません');
    }
    this.past.push(this.session.snapshot());
    this.session.restore(this.future.pop()!);
  }

  // 現在の局面から独立した新しい履歴付きセッションを作る（分岐探索用）。
  fork(): BattleHistory {
    return new BattleHistory(this.session.fork());
  }
}

export interface RunBattleOptions extends StartSessionOptions {
  maxTurns?: number;
}

// 決着まで一気に回す便利関数。BattleSession.playTurn()をループで呼ぶだけの薄いラッパー。
export async function runBattle(
  teamA: Pokemon[],
  teamB: Pokemon[],
  agentA: BattleAgent,
  agentB: BattleAgent,
  options: RunBattleOptions = {}
): Promise<BattleResult> {
  const maxTurns = options.maxTurns ?? 50;
  // 先発はエージェントに決めさせる（leadA/leadB を明示した場合はそちらを優先）。
  // これまでは team[0] 固定だったため、メガ枠が2番目以降の構築が1ターン目からメガを出せず、
  // 構築の強さではなく並び順を測ってしまっていた。
  const session = await BattleSession.start(teamA, teamB, {
    ...options,
    leadA: options.leadA ?? (await agentA.selectLead(teamA)),
    leadB: options.leadB ?? (await agentB.selectLead(teamB)),
  });

  while (!session.isFinished() && session.engine.turn < maxTurns) {
    await session.playTurn(agentA, agentB);
  }

  return {
    winner: session.isFinished() ? session.winner() : null,
    turns: session.engine.turn,
    log: session.engine.getLog(),
    reasoningLog: session.reasoningLog,
  };
}
