import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';

import { Pokemon } from './pokemon.js';
import { TYPE_CHART } from './type-chart.js';
import { createMove, MOVE_CATEGORIES, type MoveInput } from './move.js';
import { TYPE_NAMES } from './type-names.js';
import { BattleSession, BattleHistory } from './battle-runner.js';
import { RandomBattleAgent } from './ai/battle-agent.js';
import type { AgentDecision } from './ai/battle-agent.js';
import type { AgentAction, TypeName } from './types.js';
import { MoveValidator } from './move-validator.js';
import { createStatusState, NO_STATUS } from './status-state.js';
import { ABILITY_NAMES } from './ability-names.js';
import { ITEM_NAMES } from './item-names.js';

// このMCPサーバーは「ルール判定係」に徹する。行動を決めるのはMCPクライアント
// （このサーバーを呼び出すLLM/人間）であり、サーバー側でLLMを呼ぶことはしない。
// クライアントはget_battle_stateで盤面を確認し、apply_turn/apply_forced_switchに
// 決定済みの行動を渡す。actionA/actionBに"auto"を渡した陣営だけはRandomBattleAgentが
// 代わりに決める（対戦相手をランダムにしたい場合向け）。

const TypeNameSchema = z.enum(TYPE_NAMES);
const MoveCategorySchema = z.enum(MOVE_CATEGORIES);
const StatusConditionSchema = z.enum(['sleep', 'poison', 'burn', 'paralysis', 'freeze', 'badly-poisoned']);
const FieldEffectSchema = z.enum([
  'tailwind', 'trick-room', 'reflect', 'light-screen', 'stealth-rock', 'spikes', 'toxic-spikes',
  'psychic-terrain', 'misty-terrain', 'electric-terrain', 'grassy-terrain', 'aurora-veil', 'sticky-web',
]);
const StatStageKeySchema = z.enum(['ATK', 'DEF', 'SPATK', 'SPDEF', 'SPEED']);

const BaseStatsSchema = z.object({
  HP: z.number().int().positive(),
  ATK: z.number().int().nonnegative(),
  DEF: z.number().int().nonnegative(),
  SPATK: z.number().int().nonnegative(),
  SPDEF: z.number().int().nonnegative(),
  SPEED: z.number().int().nonnegative(),
});

// 上限（1能力32・合計66）はStatPointSystem.validateStatPointsが検証するため、ここでは非負整数のみ見る。
const StatPointsSchema = z.object({
  HP: z.number().int().nonnegative().optional(),
  ATK: z.number().int().nonnegative().optional(),
  DEF: z.number().int().nonnegative().optional(),
  SPATK: z.number().int().nonnegative().optional(),
  SPDEF: z.number().int().nonnegative().optional(),
  SPEED: z.number().int().nonnegative().optional(),
});

const MoveInputSchema = z.object({
  name: z.string(),
  type: TypeNameSchema,
  power: z.number().int().nonnegative(),
  accuracy: z.number().int().min(0).max(100).optional(),
  pp: z.number().int().nonnegative(),
  maxPP: z.number().int().nonnegative().optional(),
  category: MoveCategorySchema.optional(),
  status: StatusConditionSchema.nullable().optional(),
  priority: z.number().int().optional(),
  effectChance: z.number().nullable().optional(),
  fieldEffect: FieldEffectSchema.nullable().optional(),
  secondaryEffect: z.object({ status: StatusConditionSchema, chance: z.number().min(0).max(100) }).nullable().optional(),
  selfStatChange: z.array(z.object({ stat: StatStageKeySchema, delta: z.number().int() })).nullable().optional(),
  targetStatChange: z.array(z.object({ stat: StatStageKeySchema, delta: z.number().int(), chance: z.number().min(0).max(100) })).nullable().optional(),
  inflictsSeed: z.boolean().optional(),
  weatherHeal: z.boolean().optional(),
  multiHit: z.boolean().optional(),
  maxHits: z.number().int().positive().optional(),
  multiHitPowers: z.array(z.number().int().nonnegative()).optional(),
  pivot: z.boolean().optional(),
  crashDamage: z.boolean().optional(),
  contact: z.boolean().optional(),
  restoresShieldForm: z.boolean().optional(),
  inflictsSpikes: z.boolean().optional(),
  weather: z.enum(['sand', 'rain', 'sun', 'snow']).nullable().optional(),
  // T1〜T7 と現環境構築の対応で増えた効果（MCP 経由でも指定できるようにする）。
  inflictsDrowsy: z.boolean().optional(),
  selfHealPercent: z.number().min(0).max(1).nullable().optional(),
  usesDefenseForAttack: z.boolean().optional(),
  inflictsEncore: z.boolean().optional(),
  inflictsTaunt: z.boolean().optional(),
  boostedByPsychicTerrain: z.boolean().optional(),
  drainPercent: z.number().min(0).max(1).nullable().optional(),
  resetsStatStages: z.boolean().optional(),
  createsSubstitute: z.boolean().optional(),
  protects: z.boolean().optional(),
  rests: z.boolean().optional(),
  recoilPercent: z.number().min(0).max(1).nullable().optional(),
  recoilMaxHpPercent: z.number().min(0).max(1).nullable().optional(),
  usesTargetAttack: z.boolean().optional(),
  weightBasedPower: z.boolean().optional(),
  knockOff: z.boolean().optional(),
  failsIfNoItem: z.boolean().optional(),
  doublesIfTargetDamaged: z.boolean().optional(),
  powerPerFaintedAlly: z.boolean().optional(),
  flinchChance: z.number().min(0).max(100).optional(),
  reflectsSpecialDamage: z.boolean().optional(),
  doublesIfHitFirst: z.boolean().optional(),
  superEffectiveOnWater: z.boolean().optional(),
  healingWish: z.boolean().optional(),
  // さいきのいのり（変化技）: ひんしの味方1体を最大HPの半分で復活させる。
  revivesFainted: z.boolean().optional(),
  // でんこうそうげき（攻撃技）: 攻撃後に自分がこのタイプを失う。
  selfLosesType: TypeNameSchema.nullable().optional(),
  priorityInGrassyTerrain: z.boolean().optional(),
  alwaysCrit: z.boolean().optional(),
  failsUnlessTargetAttacks: z.boolean().optional(),
  wishes: z.boolean().optional(),
  forcesSwitch: z.boolean().optional(),
  terrainPulse: z.boolean().optional(),
  // こんらんの追加効果・天候による命中率・溜め技・無防備（攻撃技）と、使用者が倒れる変化技（おきみやげ）。
  confusionChance: z.number().min(0).max(100).optional(),
  accuracyInWeather: z.partialRecord(z.enum(['sand', 'rain', 'sun', 'snow']), z.union([z.number().min(0).max(100), z.literal('always')])).nullable().optional(),
  chargesFirst: z.boolean().optional(),
  chargeSkipWeather: z.enum(['sand', 'rain', 'sun', 'snow']).nullable().optional(),
  leavesWideOpen: z.boolean().optional(),
  rechargesAfter: z.boolean().optional(),
  speedRatioPower: z.boolean().optional(),
  clearsTerrain: z.boolean().optional(),
  userFaints: z.boolean().optional(),
}).refine(
  (data) => {
    if (data.multiHitPowers && data.maxHits && data.multiHitPowers.length !== data.maxHits) {
      return false;
    }
    return true;
  },
  { message: 'multiHitPowers の長さは maxHits と一致する必要があります' }
);

const PokemonInputSchema = z.object({
  name: z.string(),
  types: z.array(TypeNameSchema).min(1).max(2),
  ability: z.enum(ABILITY_NAMES),
  item: z.enum(ITEM_NAMES).nullable(),
  baseStats: BaseStatsSchema,
  // 能力ポイント（1ポイント=実数値1。1能力32・合計66が上限）。省略した能力は無振り。
  statPoints: StatPointsSchema.optional(),
  // 性格名（「わんぱく」等のひらがな表記、「腕白」等の漢字表記のどちらでも可）。省略時は無補正。
  nature: z.string().nullable().optional(),
  moves: z.array(MoveInputSchema).min(1).max(4),
  currentHP: z.number().int().nonnegative().optional(),
  status: StatusConditionSchema.nullable().optional(),
  // フォルムチェンジ（バトルスイッチ等）。現在のフォルム名と、フォルム別種族値。
  form: z.enum(['normal', 'shield', 'blade']).optional(),
  formStats: z.record(z.string(), z.object({ baseStats: BaseStatsSchema })).optional(),
});

const ConcreteActionSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('move'),
    moveIndex: z.number().int().nonnegative(),
    megaEvolve: z.boolean().optional(),
  }),
  z.object({ type: z.literal('switch'), pokemonIndex: z.number().int().nonnegative() }),
  z.object({ type: z.literal('forfeit') }),
]);

const ActionInputSchema = z.union([ConcreteActionSchema, z.literal('auto')]);

type ActionInput = z.infer<typeof ActionInputSchema>;

interface StoredSession {
  history: BattleHistory;
}

// MCP の技入力は全カテゴリのフィールドがフラットに並ぶため、ここで category ごとの
// 入力型へ振り分ける。変化技はダメージ技専用のフィールド（multiHit 等）を持たないので、
// 混入していてもこの境界で落とす。
function toMoveInput(spec: z.infer<typeof MoveInputSchema>): MoveInput {
  const shared = {
    name: spec.name,
    type: spec.type,
    accuracy: spec.accuracy,
    pp: spec.pp,
    maxPP: spec.maxPP,
    priority: spec.priority,
    effectChance: spec.effectChance,
    fieldEffect: spec.fieldEffect,
    selfStatChange: spec.selfStatChange,
    targetStatChange: spec.targetStatChange,
    inflictsSeed: spec.inflictsSeed,
    weatherHeal: spec.weatherHeal,
    weather: spec.weather,
    pivot: spec.pivot,
    restoresShieldForm: spec.restoresShieldForm,
    revivesFainted: spec.revivesFainted,
    userFaints: spec.userFaints,
  };

  if (spec.category === 'status') {
    return { ...shared, category: 'status', status: spec.status };
  }

  return {
    ...shared,
    category: spec.category,
    power: spec.power,
    secondaryEffect: spec.secondaryEffect,
    multiHit: spec.multiHit,
    maxHits: spec.maxHits,
    multiHitPowers: spec.multiHitPowers,
    crashDamage: spec.crashDamage,
    contact: spec.contact,
    inflictsSpikes: spec.inflictsSpikes,
    selfLosesType: spec.selfLosesType,
    confusionChance: spec.confusionChance,
    accuracyInWeather: spec.accuracyInWeather,
    chargesFirst: spec.chargesFirst,
    chargeSkipWeather: spec.chargeSkipWeather,
    leavesWideOpen: spec.leavesWideOpen,
    rechargesAfter: spec.rechargesAfter,
    speedRatioPower: spec.speedRatioPower,
    clearsTerrain: spec.clearsTerrain,
  };
}

function buildPokemon(spec: z.infer<typeof PokemonInputSchema>): Pokemon {
  const pokemon = new Pokemon({
    name: spec.name,
    types: [...spec.types] as TypeName[],
    ability: spec.ability,
    item: spec.item,
    baseStats: spec.baseStats,
    statPoints: spec.statPoints,
    nature: spec.nature ?? null,
    statusState: spec.status ? createStatusState(spec.status) : NO_STATUS,
    form: spec.form,
    formStats: spec.formStats,
    moves: spec.moves.map((move) => createMove(toMoveInput(move))),
  });
  // currentHP は maxHP を超えないようクランプ
  if (spec.currentHP !== undefined) {
    pokemon.currentHP = Math.min(spec.currentHP, pokemon.maxHP);
  }
  return pokemon;
}

// タイプ相性のラベルを返す（本編の技リスト表示と同じ）
function getEffectivenessLabel(attackType: TypeName, defenderTypes: TypeName[]): string {
  let effectiveness = 1.0;
  for (const type of defenderTypes) {
    const chart = TYPE_CHART[attackType];
    if (chart) {
      effectiveness *= chart[type] ?? 1.0;
    }
  }
  if (effectiveness === 0) return '無効';
  if (effectiveness >= 2) return '効果ばつぐん';
  if (effectiveness <= 0.5) return '効果いまひとつ';
  return '';
}

function pokemonView(pokemon: Pokemon, opponentTypes?: TypeName[]) {
  return {
    name: pokemon.name,
    types: pokemon.types,
    ability: pokemon.ability,
    item: pokemon.item,
    status: pokemon.status,
    statStages: { ...pokemon.statStages },
    toxicCounter: pokemon.statusState.kind === 'badly-poisoned' ? pokemon.statusState.elapsedTurns : 0,
    isSeeded: pokemon.isSeeded,
    isConfused: pokemon.isConfused,
    chargingMove: pokemon.chargingMoveName,
    wideOpen: pokemon.wideOpen,
    rechargingMove: pokemon.rechargingMoveName,
    lockedMove: pokemon.lockedMove,
    isFainted: pokemon.isFainted,
    currentHP: pokemon.currentHP,
    maxHP: pokemon.maxHP,
    hpPercent: Math.round((pokemon.currentHP / pokemon.maxHP) * 100),
    moves: pokemon.moves.map((move, index) => ({
      index,
      name: move.name,
      type: move.type,
      category: move.category,
      power: move.power,
      accuracy: move.accuracy,
      pp: move.pp,
      maxPP: move.maxPP,
      pivot: move.pivot ?? false,
      // タイプ相性の目安（相手の先頭ポケモンに対して）
      // 実際のダメージは特性・道具等で変動するため、これは参考情報
      effectiveness: opponentTypes && move.category !== 'status' ? getEffectivenessLabel(move.type, opponentTypes) : undefined,
    })),
  };
}

/**
 * 不完全情報対応: プレイヤーに見える情報のみ返す。
 * - 自分のチーム: 全情報
 * - 相手の先頭: タイプ・HP・状態・statStages のみ（技・持ち物・特性は隠す）
 * - 相手の控え: タイプ・HP・isFainted のみ
 */
function visiblePokemonView(pokemon: Pokemon, isOwn: boolean, isActive: boolean, opponentTypes?: TypeName[]) {
  if (isOwn) {
    return pokemonView(pokemon, opponentTypes);
  }
  // 相手のポケモン（HPは%のみ、正確な数値は隠す）
  const base = {
    name: pokemon.name,
    types: pokemon.types,
    isFainted: pokemon.isFainted,
    hpPercent: Math.round((pokemon.currentHP / pokemon.maxHP) * 100),
  };
  if (isActive) {
    // 先頭: ステータスと能力ランクは見える
    return {
      ...base,
      status: pokemon.status,
      isConfused: pokemon.isConfused,
      chargingMove: pokemon.chargingMoveName,
      wideOpen: pokemon.wideOpen,
      rechargingMove: pokemon.rechargingMoveName,
      statStages: { ...pokemon.statStages },
    };
  }
  // 控え: タイプとHPのみ
  return base;
}

function stateView(stored: StoredSession) {
  const { session } = stored.history;
  return {
    turn: session.engine.turn,
    weather: session.engine.weather,
    weatherTurnsLeft: session.engine.weatherTurnsLeft,
    trickRoom: session.engine.trickRoom,
    trickRoomTurnsLeft: session.engine.trickRoomTurnsLeft,
    stealthRock: { ...session.engine.field.stealthRock },
    spikes: { ...session.engine.field.spikes },
    toxicSpikes: { ...session.engine.field.toxicSpikes },
    tailwind: { ...session.engine.field.tailwind },
    reflect: { ...session.engine.field.reflect },
    lightScreen: { ...session.engine.field.lightScreen },
    auroraVeil: { ...session.engine.field.auroraVeil },
    teamA: session.teamA.map((p) => pokemonView(p)),
    teamB: session.teamB.map((p) => pokemonView(p)),
    activeIndexA: session.teamA.indexOf(session.activeA),
    activeIndexB: session.teamB.indexOf(session.activeB),
    canMegaEvolveSide0: session.canMegaEvolve(0),
    canMegaEvolveSide1: session.canMegaEvolve(1),
    needsForcedSwitchSide0: session.needsForcedSwitch(0),
    needsForcedSwitchSide1: session.needsForcedSwitch(1),
    needsPivotSwitchSide0: session.needsPivotSwitch(0),
    needsPivotSwitchSide1: session.needsPivotSwitch(1),
    isTurnComplete: session.isTurnComplete(),
    isFinished: session.isFinished(),
    winner: session.isFinished() ? session.winner() : null,
    canUndo: stored.history.canUndo(),
    canRedo: stored.history.canRedo(),
  };
}

type UsedMove = { name: string; type: string; category: string };

function movesUsedBy(used: Record<string, UsedMove[]>, pokemon: Pokemon): UsedMove[] {
  const moves = [...(used[pokemon.name] ?? [])];
  if (pokemon.baseName !== pokemon.name) {
    for (const move of used[pokemon.baseName] ?? []) {
      if (!moves.some((m) => m.name === move.name)) moves.push(move);
    }
  }
  return moves;
}

/**
 * 不完全情報対応: 指定されたサイドから見た可視状態を返す。
 * - 自分のチーム: 全情報
 * - 相手の先頭: タイプ・HP・状態・statStages のみ
 * - 相手の控え: タイプ・HP のみ
 * - 相手が使った技: 記憶した分のみ（名前・タイプ・カテゴリ）
 */
function visibleStateView(stored: StoredSession, side: 0 | 1) {
  const { session } = stored.history;
  const myTeam = side === 0 ? session.teamA : session.teamB;
  const opponentTeam = side === 0 ? session.teamB : session.teamA;
  const myActiveIndex = side === 0 ? session.teamA.indexOf(session.activeA) : session.teamB.indexOf(session.activeB);
  const opponentActiveIndex = side === 0 ? session.teamB.indexOf(session.activeB) : session.teamA.indexOf(session.activeA);
  const myActive = myTeam[myActiveIndex];
  const opponentActive = opponentTeam[opponentActiveIndex];

  // 相手が使った技を記憶（moveLog から抽出）
  const opponentMovesUsed: Record<string, UsedMove[]> = {};
  for (const entry of session.engine.moveLog) {
    if (entry.side !== side) {
      const pokemonName = entry.pokemonName;
      if (!opponentMovesUsed[pokemonName]) {
        opponentMovesUsed[pokemonName] = [];
      }
      const moveName = entry.moveName;
      if (!opponentMovesUsed[pokemonName].some(m => m.name === moveName)) {
        opponentMovesUsed[pokemonName].push({
          name: moveName,
          type: entry.moveType,
          category: entry.moveCategory,
        });
      }
    }
  }

  return {
    turn: session.engine.turn,
    weather: session.engine.weather,
    weatherTurnsLeft: session.engine.weatherTurnsLeft,
    trickRoom: session.engine.trickRoom,
    trickRoomTurnsLeft: session.engine.trickRoomTurnsLeft,
    stealthRock: { ...session.engine.field.stealthRock },
    spikes: { ...session.engine.field.spikes },
    toxicSpikes: { ...session.engine.field.toxicSpikes },
    tailwind: { ...session.engine.field.tailwind },
    reflect: { ...session.engine.field.reflect },
    lightScreen: { ...session.engine.field.lightScreen },
    auroraVeil: { ...session.engine.field.auroraVeil },
    myTeam: myTeam.map((p, i) => visiblePokemonView(p, true, i === myActiveIndex, opponentActive?.types)),
    opponentTeam: opponentTeam.map((p, i) => ({
      ...visiblePokemonView(p, false, i === opponentActiveIndex, myActive?.types),
      // メガシンカすると名前が変わるので、メガシンカ前の名前で記録された技も合わせる。
      movesUsed: movesUsedBy(opponentMovesUsed, p),
    })),
    myActiveIndex,
    opponentActiveIndex,
    canMegaEvolve: session.canMegaEvolve(side),
    needsForcedSwitch: session.needsForcedSwitch(side),
    needsPivotSwitch: session.needsPivotSwitch(side),
    // TODO: 瀕死後の強制交代時は、相手の行動入力を不可能にする制約を追加
    // 片方がneedsForcedSwitch=trueの場合、相手は行動を入力できないようにする
    // 実装案: opponentNeedsForcedSwitchフィールドを追加し、trueの場合はクライアント側で入力をブロック
    opponentNeedsForcedSwitch: session.needsForcedSwitch(side === 0 ? 1 : 0),
    isTurnComplete: session.isTurnComplete(),
    isFinished: session.isFinished(),
    winner: session.isFinished() ? session.winner() : null,
    canUndo: stored.history.canUndo(),
    canRedo: stored.history.canRedo(),
  };
}

function jsonResult(data: unknown): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
}

function errorResult(error: unknown): CallToolResult {
  return {
    content: [{ type: 'text', text: `Error: ${error instanceof Error ? error.message : String(error)}` }],
    isError: true,
  };
}

async function handle(fn: () => unknown): Promise<CallToolResult> {
  try {
    return jsonResult(await fn());
  } catch (error) {
    return errorResult(error);
  }
}

// テストからも呼べるよう、サーバー構築（ツール登録）と起動（stdio接続）を分離している。
// 呼び出すたびにセッションストアを新しく持つ、独立したサーバーインスタンスを返す。
export function createBattleServer(): McpServer {
  const sessions = new Map<string, StoredSession>();
  const randomAgent = new RandomBattleAgent();
  const moveValidator = new MoveValidator();

  function requireSession(sessionId: string): StoredSession {
    const stored = sessions.get(sessionId);
    if (!stored) {
      throw new Error(`セッションが見つかりません: ${sessionId}`);
    }
    return stored;
  }

  // シングルバトルなので技の対象は常に 0 (BattleAgent の実装と同じ)。
  function toAgentAction(input: z.infer<typeof ConcreteActionSchema>): AgentAction {
    return input.type === 'move' ? { ...input, target: 0 } : input;
  }

  async function resolveDecision(
    input: ActionInput,
    side: 0 | 1,
    session: BattleSession,
    reasoning: string | undefined
  ): Promise<AgentDecision> {
    if (input === 'auto') {
      return randomAgent.selectAction(session.getContext(side));
    }
    return { action: toAgentAction(input), reasoning };
  }

  const server = new McpServer({ name: 'pokemon-champions-battle-engine', version: '1.0.0' });

  server.registerTool(
    'start_battle',
    {
      description:
        '新しいバトルセッションを開始する。行動の決定は行わず、盤面の初期化だけを行う。'
        + 'sessionIdを覚えておき、以降の呼び出しに渡すこと。',
      inputSchema: {
        teamA: z.array(PokemonInputSchema).min(1).max(6),
        teamB: z.array(PokemonInputSchema).min(1).max(6),
        leadIndexA: z.number().int().nonnegative().optional(),
        leadIndexB: z.number().int().nonnegative().optional(),
      },
    },
    ({ teamA, teamB, leadIndexA, leadIndexB }) =>
      handle(async () => {
        // 技の検証: 未登録技は警告をログに残す
        const allMoves = [...teamA, ...teamB].flatMap((p) => p.moves.map((m) => m.name));
        const uniqueMoves = [...new Set(allMoves)];
        for (const moveName of uniqueMoves) {
          const cached = moveValidator.validateFromCache(moveName);
          if (cached === null) {
            // キャッシュにない技 → PokeAPI で検証（非同期）
            const entry = await moveValidator.validateAndCache(moveName);
            // 「検証できなかった（unverified）」技は無効とは限らないため警告しない。
            // Poke API が存在しない技だと判定したときだけ警告する。
            if (entry.status === 'invalid') {
              console.error(`[警告] 未登録技: ${moveName} (${entry.reason})`);
            }
          }
        }

        // ポケモン別技習得チェック
        for (const pokemon of [...teamA, ...teamB]) {
          const moveNames = pokemon.moves.map((m) => m.name);
          const { invalid } = await moveValidator.validateLearnset(pokemon.name, moveNames);
          if (invalid.length > 0) {
            console.error(`[警告] ${pokemon.name}は ${invalid.join(',')} を覚えないはず`);
          }
        }

        const pokemonA = teamA.map(buildPokemon);
        const pokemonB = teamB.map(buildPokemon);

        const session = await BattleSession.start(pokemonA, pokemonB, {
          leadA: leadIndexA !== undefined ? pokemonA[leadIndexA] : undefined,
          leadB: leadIndexB !== undefined ? pokemonB[leadIndexB] : undefined,
        });

        const sessionId = randomUUID();
        const stored: StoredSession = { history: new BattleHistory(session) };
        sessions.set(sessionId, stored);

        return { sessionId, state: stateView(stored) };
      })
  );

  server.registerTool(
    'get_battle_state',
    {
      description: '指定したセッションの現在の盤面状態（両陣営のHP・技PP・天候・ステルスロック等）を取得する。',
      inputSchema: { sessionId: z.string() },
    },
    ({ sessionId }) => handle(() => stateView(requireSession(sessionId)))
  );

  server.registerTool(
    'get_visible_state',
    {
      description: '不完全情報対応: 指定されたサイドから見た可視状態を返す。自分のチームは全情報、相手は先頭のみ詳細（技・持ち物は隠す）。',
      inputSchema: {
        sessionId: z.string(),
        side: z.union([z.literal(0), z.literal(1)]),
      },
    },
    ({ sessionId, side }) => handle(() => visibleStateView(requireSession(sessionId), side))
  );

  server.registerTool(
    'apply_forced_switch',
    {
      description:
        '瀕死になったポケモンの交代先を指定する。needsForcedSwitchSide0/1がtrueの側でのみ有効。'
        + '両陣営とも瀕死交代が不要な状態でapply_turnを呼ぶ前に、必要な側から先に呼ぶこと。',
      inputSchema: {
        sessionId: z.string(),
        side: z.union([z.literal(0), z.literal(1)]),
        pokemonIndex: z.number().int().nonnegative(),
        reasoning: z.string().optional(),
      },
    },
    ({ sessionId, side, pokemonIndex, reasoning }) =>
      handle(() => {
        const stored = requireSession(sessionId);
        const { session } = stored.history;

        stored.history.checkpoint();
        session.beginTurn();
        try {
          session.applyForcedSwitch(side, { action: { type: 'switch', pokemonIndex }, reasoning });
        } catch (error) {
          // 不正な交代先などで失敗したら、チェックポイントとターン開始ごと巻き戻す（apply_turn と同じ）。
          stored.history.rollback();
          throw error;
        }

        return stateView(stored);
      })
  );

  server.registerTool(
    'apply_turn',
    {
      description:
        '両陣営の行動を同時に適用し、1ターン進める。行動には具体的な行動'
        + '（{type:"move",moveIndex,megaEvolve?} / {type:"switch",pokemonIndex} / {type:"forfeit"}）か、'
        + '"auto"（その陣営はRandomBattleAgentに任せる）を指定する。'
        + 'megaEvolve:trueはcanMegaEvolveSide0/1がtrueの側でのみ有効で、その技と同時にメガシンカする。'
        + 'needsForcedSwitchSide0/1のいずれかがtrueの間は使えない（先にapply_forced_switchを呼ぶこと）。'
        + 'pivot:trueの技（とんぼがえり等）が成立するとターンはそこで中断し、'
        + 'needsPivotSwitchSide0/1がtrue・isTurnCompleteがfalseで返る。'
        + 'その場合はapply_pivot_switchで交代先を指定するとターンの残りが再開される。',
      inputSchema: {
        sessionId: z.string(),
        actionA: ActionInputSchema,
        actionB: ActionInputSchema,
        reasoningA: z.string().optional(),
        reasoningB: z.string().optional(),
      },
    },
    ({ sessionId, actionA, actionB, reasoningA, reasoningB }) =>
      handle(async () => {
        const stored = requireSession(sessionId);
        const { session } = stored.history;

        // バリデーションを副作用の前に行う
        if (session.needsForcedSwitch(0) || session.needsForcedSwitch(1)) {
          throw new Error('瀕死のポケモンが残っています。先にapply_forced_switchを呼んでください。');
        }

        stored.history.checkpoint();
        session.beginTurn();

        try {
          const [decisionA, decisionB] = await Promise.all([
            resolveDecision(actionA, 0, session, reasoningA),
            resolveDecision(actionB, 1, session, reasoningB),
          ]);

          session.applyTurn(decisionA, decisionB);
          // pivot技で中断した場合はターンを閉じない（apply_pivot_switchが続きを進める）。
          if (session.isTurnComplete()) {
            session.endTurn();
          }
        } catch (error) {
          // エラー時はスナップショットを巻き戻す（redo 履歴には残さない）
          stored.history.rollback();
          throw error;
        }

        return stateView(stored);
      })
  );

  server.registerTool(
    'apply_pivot_switch',
    {
      description:
        'とんぼがえり等のpivot技で攻撃後に退場する側の交代先を指定し、中断していたターンを再開する。'
        + 'needsPivotSwitchSide0/1がtrueの側でのみ有効。'
        + '本編と同じく、技の結果（ダメージ・撃破の有無・相手の行動）を見てから交代先を選べる。'
        + '再開後に相手もpivot技を使っていた場合は再びneedsPivotSwitchが立つため、'
        + 'isTurnCompleteがtrueになるまで繰り返し呼ぶこと。',
      inputSchema: {
        sessionId: z.string(),
        side: z.union([z.literal(0), z.literal(1)]),
        pokemonIndex: z.number().int().nonnegative(),
        reasoning: z.string().optional(),
      },
    },
    ({ sessionId, side, pokemonIndex, reasoning }) =>
      handle(() => {
        const stored = requireSession(sessionId);
        const { session } = stored.history;

        session.applyPivotSwitch(side, { action: { type: 'switch', pokemonIndex }, reasoning });
        if (session.isTurnComplete()) {
          session.endTurn();
        }

        return stateView(stored);
      })
  );

  server.registerTool(
    'undo',
    {
      description: '直前の操作（apply_turnまたはapply_forced_switch）を取り消す。',
      inputSchema: { sessionId: z.string() },
    },
    ({ sessionId }) =>
      handle(() => {
        const stored = requireSession(sessionId);
        stored.history.undo();
        return stateView(stored);
      })
  );

  server.registerTool(
    'redo',
    {
      description: 'undoで取り消した操作をやり直す。',
      inputSchema: { sessionId: z.string() },
    },
    ({ sessionId }) =>
      handle(() => {
        const stored = requireSession(sessionId);
        stored.history.redo();
        return stateView(stored);
      })
  );

  server.registerTool(
    'fork_battle',
    {
      description:
        '現在の局面から独立した新しいセッションを複製する（別々の行動を試して比較する分岐探索用）。'
        + '複製後は元のセッションと状態を共有しない。',
      inputSchema: { sessionId: z.string() },
    },
    ({ sessionId }) =>
      handle(() => {
        const stored = requireSession(sessionId);
        const forkedHistory = stored.history.fork();
        const forkedSessionId = randomUUID();
        const forkedStored: StoredSession = { history: forkedHistory };
        sessions.set(forkedSessionId, forkedStored);
        return { sessionId: forkedSessionId, state: stateView(forkedStored) };
      })
  );

  server.registerTool(
    'get_battle_log',
    {
      description: 'これまでの戦闘ログ（本文）と、行動ごとの思考理由ログを取得する。',
      inputSchema: { sessionId: z.string() },
    },
    ({ sessionId }) =>
      handle(() => {
        const stored = requireSession(sessionId);
        return {
          log: stored.history.session.engine.getLog(),
          reasoningLog: stored.history.session.reasoningLog,
        };
      })
  );

  server.registerTool(
    'list_battles',
    {
      description: '現在サーバー上に存在するセッションIDの一覧を取得する。',
      inputSchema: {},
    },
    () => handle(() => ({ sessionIds: [...sessions.keys()] }))
  );

  return server;
}
