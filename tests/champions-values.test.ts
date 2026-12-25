import { BattleEngine } from '../src/battle-engine.js';
import { BattleSession } from '../src/battle-runner.js';
import { restoreBattle, snapshotBattle } from '../src/battle-snapshot.js';
import { Pokemon } from '../src/pokemon.js';
import type { PokémonConstructorData } from '../src/pokemon.js';
import { createMove } from '../src/move.js';
import type { AgentDecision } from '../src/ai/battle-agent.js';
import type { StatusCondition, TypeName, WeatherType } from '../src/types.js';
import type { AbilityName } from '../src/ability-names.js';
import type { ItemName } from '../src/item-names.js';
import { fixedRandom, scriptedRandom } from './helpers/scripted-random.js';

// 本編から変わった数値を、チャンピオンズの仕様で固定する。
// 出典は docs/IMPLEMENTED_ITEMS.md「チャンピオンズの数値」。

const STATS = { HP: 320, ATK: 100, DEF: 100, SPATK: 100, SPDEF: 100, SPEED: 100 };
const mon = (over: Partial<PokémonConstructorData> = {}) =>
  new Pokemon({ name: 'テスト', types: ['normal'], ability: 'none', item: null, baseStats: STATS, stats: { ...STATS }, moves: [tackle()], ...over });

const tackle = () => createMove({ name: 'たいあたり', type: 'normal', category: 'physical', power: 40, accuracy: 100, pp: 35 });
const splash = () => createMove({ name: 'こうそくいどう', type: 'psychic', category: 'status', pp: 20, selfStatChange: [{ stat: 'SPEED', delta: 2 }] });
const protect = () => createMove({ name: 'まもる', type: 'normal', category: 'status', pp: 40, priority: 4, protects: true });
const attack = (name: string, type: TypeName, status?: StatusCondition) =>
  createMove({ name, type, category: 'special', power: 40, accuracy: 100, pp: 20, ...(status ? { secondaryEffect: { status, chance: 100 } } : {}) });

function duel(a: Pokemon, b: Pokemon, rng = fixedRandom(0.5)): BattleEngine {
  const engine = new BattleEngine({ rng });
  engine.registerTeams([a], [b]);
  engine.setActivePokemon(0, a);
  engine.setActivePokemon(1, b);
  return engine;
}

const first: AgentDecision = { action: { type: 'move', moveIndex: 0, target: 0 } };

// 先頭の特性で張ったものが、何ターン目まで続くか（そのターンの技フェーズで有効だったターン数）。
async function activeTurns(lead: Pokemon, isActive: (engine: BattleEngine) => boolean): Promise<number> {
  lead.moves = [splash()];
  const session = await BattleSession.start([lead, mon()], [mon({ name: '相手', moves: [splash()] }), mon()], { rng: fixedRandom(0.5) });
  let turns = 0;
  for (let i = 0; i < 12; i++) {
    session.beginTurn();
    if (isActive(session.engine)) turns++;
    session.applyTurn(first, first);
    session.endTurn();
  }
  return turns;
}

describe('天候・フィールドのターン数', () => {
  const cases: [AbilityName, WeatherType, ItemName][] = [
    ['drizzle', 'rain', 'damp-rock'], ['drought', 'sun', 'heat-rock'], ['sand-stream', 'sand', 'smooth-rock'], ['snow-warning', 'snow', 'icy-rock'],
  ];
  test.each(cases)('先頭の %s の天候は5ターン、対応するいわを持っていれば8ターン続く', async (ability, weather, rock) => {
    const isActive = (engine: BattleEngine) => engine.weather === weather;
    expect(await activeTurns(mon({ ability }), isActive)).toBe(5);
    expect(await activeTurns(mon({ ability, item: rock }), isActive)).toBe(8);
    expect(await activeTurns(mon({ ability, item: rock === 'damp-rock' ? 'heat-rock' : 'damp-rock' }), isActive)).toBe(5);
  });

  test.each<AbilityName>(['psychic-surge', 'electric-surge', 'grassy-surge'])('先頭の %s のフィールドは5ターン、グランドコートで8ターン続く', async (ability) => {
    const isActive = (engine: BattleEngine) => engine.field.terrain !== null;
    expect(await activeTurns(mon({ ability }), isActive)).toBe(5);
    expect(await activeTurns(mon({ ability, item: 'terrain-extender' }), isActive)).toBe(8);
  });

  test('対戦の途中で使った天候の技も、使ったターンを含めて5ターン続く', () => {
    const a = mon(), b = mon();
    const engine = duel(a, b);
    const active: boolean[] = [];
    for (let turn = 1; turn <= 6; turn++) {
      engine.startTurn();
      if (turn === 1) engine.useMove(a, b, createMove({ name: 'あまごい', type: 'water', category: 'status', pp: 8, weather: 'rain' }));
      active.push(engine.weather === 'rain');
      engine.endTurn([a], [b]);
    }
    expect(active).toEqual([true, true, true, true, true, false]);
  });
});

describe('まひ', () => {
  test('動けないのは 12.5%', () => {
    const tryMove = (roll: number) => {
      const a = mon(), b = mon();
      a.applyStatus('paralysis');
      return duel(a, b, scriptedRandom([roll, 0.5])).useMove(a, b, tackle()).outcome;
    };
    expect(tryMove(0.124)).toBe('failed');
    expect(tryMove(0.126)).not.toBe('failed');
  });
});

describe('ねむり', () => {
  // 目を覚ますまでに動けなかった回数。
  const lostActions = (roll: number) => {
    const a = mon(), b = mon({ stats: { ...STATS, HP: 9999 } });
    const engine = duel(a, b, scriptedRandom([roll, 0.5]));
    a.applyStatus('sleep', engine.rng);
    let lost = 0;
    while (engine.useMove(a, b, tackle()).outcome === 'failed') lost++;
    expect(a.status).toBeNull();
    return lost;
  };
  test('1回目は必ず動けず、2回目に 1/3 で、3回目に必ず目を覚ます', () => {
    expect(lostActions(0.33)).toBe(1);
    expect(lostActions(0.34)).toBe(2);
    expect(lostActions(0.99)).toBe(2);
  });

  test('ねむるで眠ったときは、2回動けず3回目に目を覚ます', () => {
    const a = mon(), b = mon({ stats: { ...STATS, HP: 9999 } });
    const engine = duel(a, b);
    a.currentHP = 100;
    engine.useMove(a, b, createMove({ name: 'ねむる', type: 'psychic', category: 'status', pp: 8, rests: true }));
    const outcomes = [1, 2, 3].map(() => {
      engine.endTurn([a], [b]);
      return engine.useMove(a, b, tackle()).outcome;
    });
    expect(outcomes).toEqual(['failed', 'failed', 'damaged']);
  });
});

describe('こおり', () => {
  test('動こうとするたびに25%で解け、3回目には必ず解ける', () => {
    const a = mon(), b = mon({ stats: { ...STATS, HP: 9999 } });
    a.applyStatus('freeze');
    const engine = duel(a, b, fixedRandom(0.26));
    expect([1, 2, 3].map(() => engine.useMove(a, b, tackle()).outcome)).toEqual(['failed', 'failed', 'damaged']);
    expect(a.status).toBeNull();

    const lucky = mon();
    lucky.applyStatus('freeze');
    expect(duel(lucky, b, scriptedRandom([0.24, 0.5])).useMove(lucky, b, tackle()).outcome).toBe('damaged');
  });

  test('動けなかった回数はスナップショットから復元しても残る', () => {
    const a = mon(), b = mon();
    a.applyStatus('freeze');
    const engine = duel(a, b, fixedRandom(0.9));
    engine.useMove(a, b, tackle());
    const restored = restoreBattle(snapshotBattle(engine, [a], [b], a, b));
    expect(restored.activeA.statusState).toEqual({ kind: 'freeze', failedActions: 1 });
  });

  test('ほのお技・ねっとうを受けると解け、ほかの技では解けない。フレアドライブは凍っていても出せる', () => {
    const hit = (name: string, type: TypeName) => {
      const a = mon(), b = mon();
      b.applyStatus('freeze');
      duel(a, b).useMove(a, b, attack(name, type));
      return b.status;
    };
    expect(hit('かえんほうしゃ', 'fire')).toBeNull();
    expect(hit('ねっとう', 'water')).toBeNull();
    expect(hit('なみのり', 'water')).toBe('freeze');

    const a = mon(), b = mon();
    a.applyStatus('freeze');
    expect(duel(a, b, fixedRandom(0.9)).useMove(a, b, createMove({ name: 'フレアドライブ', type: 'fire', category: 'physical', power: 120, accuracy: 100, pp: 16 })).outcome).toBe('damaged');
  });
});

describe('タイプによる状態異常の無効', () => {
  test.each<[StatusCondition, TypeName, TypeName]>([
    ['paralysis', 'electric', 'electric'], ['burn', 'fire', 'fire'], ['freeze', 'ice', 'ice'], ['poison', 'poison', 'poison'],
  ])('追加効果の %s は %s タイプに入らない', (status, immuneType, moveType) => {
    const inflicted = (types: TypeName[]) => {
      const a = mon(), b = mon({ types });
      duel(a, b, fixedRandom(0)).useMove(a, b, attack('追加効果のある技', moveType, status));
      return b.status;
    };
    expect(inflicted([immuneType])).toBeNull();
    expect(inflicted(['normal'])).toBe(status);
  });

  test('どくどくは どくタイプに効かない', () => {
    const a = mon(), b = mon({ types: ['poison'] });
    const toxic = createMove({ name: 'どくどく', type: 'poison', category: 'status', accuracy: 90, pp: 12, status: 'badly-poisoned' });
    expect(duel(a, b, fixedRandom(0)).useMove(a, b, toxic)).toMatchObject({ outcome: 'no-effect', reason: 'status-immune' });
  });
});

describe('まもるの連続使用', () => {
  test('成功率は 1 → 1/3 → 1/9 と下がる', () => {
    const second = (roll: number) => {
      const a = mon(), b = mon();
      const engine = duel(a, b, scriptedRandom([0, roll]));
      engine.useMove(a, b, protect());
      return engine.useMove(a, b, protect()).outcome;
    };
    expect(second(0.33)).toBe('effect-applied');
    expect(second(0.34)).toBe('failed');

    const third = (roll: number) => {
      const a = mon(), b = mon();
      const engine = duel(a, b, scriptedRandom([0, 0, roll]));
      engine.useMove(a, b, protect());
      engine.useMove(a, b, protect());
      return engine.useMove(a, b, protect()).outcome;
    };
    expect(third(0.11)).toBe('effect-applied');
    expect(third(0.12)).toBe('failed');
  });
});

describe('アンコール・ちょうはつ', () => {
  // かけたあと、相手の行動を何回しばるか。
  const boundActions = (effect: 'inflictsEncore' | 'inflictsTaunt', userFirst: boolean) => {
    const target = mon({ moves: [tackle(), splash()] });
    const user = mon();
    const engine = duel(user, target);
    target.recordLastMove('たいあたり');
    const cast = () => engine.useMove(user, target, createMove({ name: 'しばる技', type: 'normal', category: 'status', accuracy: 100, pp: 8, [effect]: true }));
    let bound = 0;
    for (let turn = 1; turn <= 6; turn++) {
      engine.startTurn();
      if (turn === 1 && userFirst) cast();
      if (!target.canUseMove(1)) bound++;
      engine.useMove(target, user, target.moves[0]);
      if (turn === 1 && !userFirst) cast();
      engine.endTurn([user], [target]);
    }
    return bound;
  };
  test.each(['inflictsEncore', 'inflictsTaunt'] as const)('%s は、先に当てても後に当てても相手の行動を3回しばる', (effect) => {
    expect(boundActions(effect, true)).toBe(3);
    expect(boundActions(effect, false)).toBe(3);
  });
});

describe('ねがいごと', () => {
  test('回復量は、使ったポケモンの最大HPの半分', () => {
    const user = mon({ stats: { ...STATS, HP: 400 } });
    const receiver = mon({ stats: { ...STATS, HP: 300 } });
    const foe = mon();
    const engine = duel(user, foe);
    receiver.currentHP = 10;
    engine.useMove(user, foe, createMove({ name: 'ねがいごと', type: 'normal', category: 'status', pp: 8, wishes: true }));
    engine.endTurn([user, receiver], [foe]);
    engine.setActivePokemon(0, receiver);
    const restored = restoreBattle(snapshotBattle(engine, [user, receiver], [foe], receiver, foe));
    restored.engine.endTurn(restored.teamA, restored.teamB);
    expect(restored.activeA.currentHP).toBe(210);
  });
});

describe('きれあじ', () => {
  test.each(['シャドークロー', 'ドラゴンクロー', 'ブレイククロー'])('%s も切る技として1.5倍になる', (name) => {
    const damage = (ability: AbilityName | 'none') => {
      const a = mon({ ability }), b = mon({ stats: { ...STATS, HP: 9999 } });
      const result = duel(a, b).useMove(a, b, createMove({ name, type: 'dark', category: 'physical', power: 80, accuracy: 100, pp: 16 }));
      return result.outcome === 'damaged' ? result.damage : 0;
    };
    expect(damage('sharpness') / damage('none')).toBeCloseTo(1.5, 1);
  });
});
