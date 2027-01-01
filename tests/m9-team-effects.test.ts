import { BattleEngine } from '../src/battle-engine.js';
import { BattleSession } from '../src/battle-runner.js';
import { Pokemon } from '../src/pokemon.js';
import type { PokémonConstructorData } from '../src/pokemon.js';
import { createMove } from '../src/move.js';
import { getLegalActions } from '../src/ai/battle-agent.js';
import type { AgentDecision } from '../src/ai/battle-agent.js';
import { restorePokemon, snapshotPokemon } from '../src/battle-snapshot.js';
import type { Stats } from '../src/types.js';
import { fixedRandom } from './helpers/scripted-random.js';
import { asDamageResult } from './helpers/use-move-result.js';

// シーズンM-9 の構築（レジエレキ・こだわりハチマキのカイリュー）で要る効果:
// トランジスタ、はかいこうせん（反動）、エレキボール（素早さの比）、アイススピナー（フィールド解除）。

const STATS: Stats = { HP: 900, ATK: 100, DEF: 100, SPATK: 100, SPDEF: 100, SPEED: 100 };

const mon = (over: Partial<PokémonConstructorData> & { speed?: number } = {}): Pokemon => {
  const { speed, ...data } = over;
  return new Pokemon({
    name: 'テスト', types: ['normal'], ability: 'none', item: null, baseStats: STATS,
    stats: { ...STATS, SPEED: speed ?? STATS.SPEED }, moves: [], ...data,
  });
};

const hyperBeam = () => createMove({ name: 'はかいこうせん', type: 'normal', category: 'special', power: 150, accuracy: 90, pp: 8, rechargesAfter: true });
const electroBall = () => createMove({ name: 'エレキボール', type: 'electric', category: 'special', power: 0, accuracy: 100, pp: 12, speedRatioPower: true });
const thunderbolt = (power = 90) => createMove({ name: '10まんボルト', type: 'electric', category: 'special', power, accuracy: 100, pp: 16 });
const iceSpinner = () => createMove({ name: 'アイススピナー', type: 'ice', category: 'physical', power: 80, accuracy: 100, pp: 16, contact: true, clearsTerrain: true });
const tackle = () => createMove({ name: 'たいあたり', type: 'normal', category: 'physical', power: 40, accuracy: 100, pp: 35 });

function hit(attacker: Pokemon, move: ReturnType<typeof createMove>, defender = mon(), roll = 0.5): { engine: BattleEngine; damage: number } {
  const engine = new BattleEngine({ rng: fixedRandom(roll) });
  engine.setActivePokemon(0, attacker);
  engine.setActivePokemon(1, defender);
  return { engine, damage: asDamageResult(engine.useMove(attacker, defender, move)).damage };
}

test('トランジスタ: でんき技だけ威力が1.3倍になる', () => {
  const plain = mon({ types: ['electric'] });
  const transistor = mon({ types: ['electric'], ability: 'transistor' });
  const ratio = hit(transistor, thunderbolt()).damage / hit(plain, thunderbolt()).damage;
  expect(ratio).toBeGreaterThan(1.25);
  expect(ratio).toBeLessThan(1.35);
  expect(hit(transistor, tackle()).damage).toBe(hit(plain, tackle()).damage);
});

test.each([[99, 40], [100, 60], [200, 80], [300, 120], [400, 150]])('エレキボール: 素早さ %i 対 100 なら威力 %i', (speed, power) => {
  expect(hit(mon({ speed }), electroBall()).damage).toBe(hit(mon({ speed }), thunderbolt(power)).damage);
});

test('アイススピナー: 当てるとフィールドが消える', () => {
  const engine = new BattleEngine({ rng: fixedRandom(0.5) });
  const [a, b] = [mon(), mon()];
  engine.setActivePokemon(0, a);
  engine.setActivePokemon(1, b);
  engine.setTerrainFromAbility('grassy-terrain', 5);
  engine.useMove(a, b, iceSpinner());
  expect(engine.field.terrain).toBeNull();
  expect(engine.field.terrainTurnsLeft).toBe(0);
});

describe('はかいこうせん', () => {
  const useMove = (index: number): AgentDecision => ({ action: { type: 'move', moveIndex: index, target: 0 } });
  const playTurn = (session: BattleSession, a: AgentDecision, b: AgentDecision) => {
    session.beginTurn();
    session.applyTurn(a, b);
    session.endTurn();
  };
  const start = (roll: number) => BattleSession.start(
    [mon({ name: '自分', speed: 200, moves: [hyperBeam(), tackle()] }), mon({ name: '控え', moves: [tackle()] })],
    [mon({ name: '相手', moves: [tackle()] })],
    { rng: fixedRandom(roll) },
  );

  test('当てた次のターンは動けず、交代もできない。PPは減らず、その次は動ける', async () => {
    const session = await start(0.5);
    playTurn(session, useMove(0), useMove(0));
    const user = session.activeA;
    const foe = session.activeB;
    const hp = foe.currentHP;
    expect(hp).toBeLessThan(foe.maxHP);

    session.beginTurn();
    const legal = getLegalActions(session.getContext(0));
    expect(legal.moves.map((entry) => entry.index)).toEqual([0]);
    expect(legal.switches).toEqual([]);
    // 別の行動を渡しても、動けないまま終わる。
    session.applyTurn({ action: { type: 'switch', pokemonIndex: 1 } }, useMove(0));
    session.endTurn();
    expect(session.activeA).toBe(user);
    expect(foe.currentHP).toBe(hp);
    expect(user.moves[0].pp).toBe(7);

    session.beginTurn();
    const next = getLegalActions(session.getContext(0));
    expect(next.moves.map((entry) => entry.index)).toEqual([0, 1]);
    expect(next.switches).toHaveLength(1);
  });

  test('外れたら反動は無い', async () => {
    const session = await start(0.95);
    playTurn(session, useMove(0), useMove(0));
    expect(session.activeB.currentHP).toBe(session.activeB.maxHP);
    expect(session.activeA.rechargingMoveName).toBeNull();
  });

  test('反動はスナップショットに残る', () => {
    const move = hyperBeam();
    const user = mon({ moves: [move] });
    hit(user, move);
    expect(user.rechargingMoveName).toBe('はかいこうせん');
    expect(restorePokemon(snapshotPokemon(user)).rechargingMoveName).toBe('はかいこうせん');
  });
});
