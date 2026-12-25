import { BattleEngine } from '../src/battle-engine.js';
import { BattleSession } from '../src/battle-runner.js';
import { Pokemon } from '../src/pokemon.js';
import type { PokémonConstructorData } from '../src/pokemon.js';
import { cloneMove, createMove, hasSecondaryEffect } from '../src/move.js';
import { getLegalActions } from '../src/ai/battle-agent.js';
import type { AgentDecision } from '../src/ai/battle-agent.js';
import { estimateDamage } from '../src/ai/damage-estimate.js';
import type { DamageEnvironment } from '../src/ai/damage-estimate.js';
import type { Stats } from '../src/types.js';
import { fixedRandom, scriptedRandom } from './helpers/scripted-random.js';
import { asDamageResult } from './helpers/use-move-result.js';

// 構築で使われている技の効果: エレクトロビーム（溜め）、きょけんとつげき（無防備）、
// ぼうふう（天候で変わる命中率・こんらん）、おきみやげ（使用者が倒れる）。
// 仕様の出典は docs/IMPLEMENTED_ITEMS.md「溜め技・無防備・こんらん・おきみやげ」。

const STATS: Stats = { HP: 400, ATK: 100, DEF: 100, SPATK: 100, SPDEF: 100, SPEED: 100 };

function makePokemon(over: Partial<PokémonConstructorData> & { hp?: number; speed?: number } = {}): Pokemon {
  const { hp, speed, ...data } = over;
  return new Pokemon({
    name: 'テスト',
    types: ['normal'],
    ability: 'none',
    item: null,
    baseStats: STATS,
    stats: { ...STATS, HP: hp ?? STATS.HP, SPEED: speed ?? STATS.SPEED },
    moves: [],
    ...data,
  });
}

const electroShot = () => createMove({
  name: 'エレクトロビーム', type: 'electric', category: 'special', power: 130, accuracy: 100, pp: 12,
  chargesFirst: true, chargeSkipWeather: 'rain', selfStatChange: [{ stat: 'SPATK', delta: 1 }],
});
const glaiveRush = () => createMove({
  name: 'きょけんとつげき', type: 'dragon', category: 'physical', power: 120, accuracy: 100, pp: 8, contact: true, leavesWideOpen: true,
});
const hurricane = () => createMove({
  name: 'ぼうふう', type: 'flying', category: 'special', power: 110, accuracy: 70, pp: 12,
  accuracyInWeather: { rain: 'always', sun: 50 }, confusionChance: 30,
});
const memento = () => createMove({
  name: 'おきみやげ', type: 'dark', category: 'status', accuracy: 100, pp: 12, userFaints: true,
  targetStatChange: [{ stat: 'ATK', delta: -2, chance: 100 }, { stat: 'SPATK', delta: -2, chance: 100 }],
});
const tackle = () => createMove({ name: 'たいあたり', type: 'normal', category: 'physical', power: 40, accuracy: 100, pp: 35 });
const calmMind = () => createMove({ name: 'めいそう', type: 'psychic', category: 'status', pp: 20, selfStatChange: [{ stat: 'SPATK', delta: 1 }] });
const protect = () => createMove({ name: 'まもる', type: 'normal', category: 'status', pp: 10, priority: 4, protects: true });

const useMove = (index: number): AgentDecision => ({ action: { type: 'move', moveIndex: index, target: 0 } });
const switchTo = (index: number): AgentDecision => ({ action: { type: 'switch', pokemonIndex: index } });

function field(engine: BattleEngine, a: Pokemon, b: Pokemon): void {
  engine.setActivePokemon(0, a);
  engine.setActivePokemon(1, b);
}

// 1ターン進める（強制交代が要らない場面だけで使う）。
function playTurn(session: BattleSession, a: AgentDecision, b: AgentDecision): void {
  session.beginTurn();
  session.applyTurn(a, b);
  session.endTurn();
}

describe('エレクトロビーム（溜め技）', () => {
  let attacker: Pokemon;
  let defender: Pokemon;
  let engine: BattleEngine;

  beforeEach(() => {
    // 急所なし・追加効果なし・動けない判定に当たらない乱数。
    engine = new BattleEngine({ rng: fixedRandom(0.9) });
    attacker = makePokemon({ name: 'ブリジュラス', types: ['steel', 'dragon'] });
    defender = makePokemon({ name: '相手' });
    field(engine, attacker, defender);
  });

  test('1ターン目は特攻が上がって溜めるだけで、2ターン目に攻撃する。PPの消費は1回', () => {
    const move = electroShot();
    const first = engine.useMove(attacker, defender, move);

    expect(first.outcome).toBe('effect-applied');
    expect(defender.currentHP).toBe(defender.maxHP);
    expect(attacker.statStages.SPATK).toBe(1);
    expect(attacker.chargingMoveName).toBe('エレクトロビーム');
    expect(move.pp).toBe(11);

    const second = engine.useMove(attacker, defender, move);

    expect(asDamageResult(second).damage).toBeGreaterThan(0);
    expect(attacker.statStages.SPATK).toBe(1); // 攻撃後にもう一度上がらない
    expect(attacker.chargingMoveName).toBeNull();
    expect(move.pp).toBe(11);
    expect(engine.moveLog).toHaveLength(1);
  });

  test('雨なら溜めずに、特攻が上がった状態ですぐ攻撃する', () => {
    engine.weather = 'rain';
    engine.weatherTurnsLeft = 5;
    const inRain = asDamageResult(engine.useMove(attacker, defender, electroShot())).damage;

    expect(attacker.statStages.SPATK).toBe(1);
    expect(attacker.chargingMoveName).toBeNull();

    // 溜めて撃ったときと同じダメージ（どちらも特攻+1で計算される）。
    const other = makePokemon({ name: 'ブリジュラス', types: ['steel', 'dragon'] });
    const target = makePokemon({ name: '相手' });
    const dry = new BattleEngine({ rng: fixedRandom(0.9) });
    field(dry, other, target);
    const move = electroShot();
    dry.useMove(other, target, move);
    expect(asDamageResult(dry.useMove(other, target, move)).damage).toBe(inRain);
  });

  test('PPが残り1でも、溜めた技は次のターンに撃てる', () => {
    const move = electroShot();
    move.pp = 1;
    engine.useMove(attacker, defender, move);
    expect(move.pp).toBe(0);
    expect(engine.useMove(attacker, defender, move).outcome).toBe('damaged');
  });

  test('撃つターンに動けなかったら、溜めは失われる', () => {
    const move = electroShot();
    engine.useMove(attacker, defender, move);
    attacker.applySleep(2);

    expect(engine.useMove(attacker, defender, move)).toEqual({ outcome: 'failed', reason: 'asleep' });
    expect(attacker.chargingMoveName).toBeNull();
  });

  test('溜めに入るターンは相手のまもるに防がれず、撃つターンは防がれる', () => {
    const move = electroShot();
    defender.protecting = true;
    expect(engine.useMove(attacker, defender, move).outcome).toBe('effect-applied');
    expect(engine.useMove(attacker, defender, move)).toEqual({ outcome: 'failed', reason: 'protected' });
    expect(attacker.chargingMoveName).toBeNull();
  });

  describe('対戦の中で', () => {
    async function start(rng = fixedRandom(0.9)): Promise<BattleSession> {
      const a = [
        makePokemon({ name: 'ブリジュラス', speed: 200, moves: [electroShot(), calmMind()] }),
        makePokemon({ name: '控えA', moves: [tackle()] }),
      ];
      const b = [
        makePokemon({ name: '相手', speed: 50, moves: [tackle(), protect(), memento()] }),
        makePokemon({ name: '控えB', moves: [tackle()] }),
      ];
      return BattleSession.start(a, b, { rng });
    }

    test('溜めている間は、溜めた技しか選べない（別の技・交代は不可）', async () => {
      const session = await start();
      playTurn(session, useMove(0), useMove(0));

      session.beginTurn();
      const legal = getLegalActions(session.getContext(0));
      expect(legal.moves.map(({ index }) => index)).toEqual([0]);
      expect(legal.switches).toEqual([]);
      expect(legal.canMegaEvolve).toBe(false);
    });

    test('溜めている間に別の行動を渡しても、溜めた技を撃つ', async () => {
      const session = await start();
      playTurn(session, useMove(0), useMove(0));
      const before = session.activeB.currentHP;

      playTurn(session, switchTo(1), useMove(0));

      expect(session.activeA.name).toBe('ブリジュラス');
      expect(session.activeB.currentHP).toBeLessThan(before);
      expect(session.activeA.chargingMoveName).toBeNull();
    });

    test('交代した相手に、溜めた技が当たる', async () => {
      const session = await start();
      playTurn(session, useMove(0), useMove(0));
      playTurn(session, useMove(0), switchTo(1));

      expect(session.activeB.name).toBe('控えB');
      expect(session.activeB.currentHP).toBeLessThan(session.activeB.maxHP);
    });

    test('溜めは複製（先読み）にも引き継がれる', async () => {
      const session = await start();
      playTurn(session, useMove(0), useMove(0));
      const fork = session.fork();

      expect(fork.activeA.chargingMoveName).toBe('エレクトロビーム');
      playTurn(fork, useMove(1), useMove(0));
      expect(fork.activeB.currentHP).toBeLessThan(fork.activeB.maxHP);
      expect(session.activeB.currentHP).toBe(session.activeB.maxHP);
    });

    test('先に動いた相手がおきみやげで倒れたら、溜めは失われる', async () => {
      const session = await start();
      playTurn(session, useMove(0), useMove(0));
      session.activeB.stats.SPEED = 999;
      playTurn(session, useMove(0), useMove(2));

      expect(session.activeB.isFainted).toBe(true);
      expect(session.activeA.chargingMoveName).toBeNull();
    });

    test('観察したダメージの特攻ランクは、撃ったときの値（+1）で残る', async () => {
      const session = await start();
      session.engine.weather = 'rain';
      session.engine.weatherTurnsLeft = 5;
      playTurn(session, useMove(0), useMove(0));

      const observed = session.observedDamage.find((entry) => entry.move === 'エレクトロビーム');
      expect(observed?.attackStage).toBe(1);
    });
  });
});

describe('きょけんとつげき（無防備）', () => {
  let attacker: Pokemon;
  let defender: Pokemon;
  let engine: BattleEngine;

  beforeEach(() => {
    engine = new BattleEngine({ rng: fixedRandom(0.9) });
    attacker = makePokemon({ name: 'セグレイブ', types: ['dragon', 'ice'] });
    defender = makePokemon({ name: '相手' });
    field(engine, attacker, defender);
  });

  test('当てると無防備になり、次に受けるダメージが2倍になる', () => {
    const normal = asDamageResult(engine.useMove(defender, attacker, tackle())).damage;
    engine.useMove(attacker, defender, glaiveRush());

    expect(attacker.wideOpen).toBe(true);
    // 2倍は乱数を掛ける前に入るので、端数で1ずれることがある。
    const doubled = asDamageResult(engine.useMove(defender, attacker, tackle())).damage;
    expect(Math.abs(doubled - normal * 2)).toBeLessThanOrEqual(1);
  });

  test('無防備の相手には、命中率の低い技も必ず当たる', () => {
    const shaky = () => createMove({ name: '低命中', type: 'normal', category: 'physical', power: 40, accuracy: 10, pp: 10 });
    expect(engine.useMove(defender, attacker, shaky())).toEqual({ outcome: 'failed', reason: 'missed' });

    engine.useMove(attacker, defender, glaiveRush());
    expect(engine.useMove(defender, attacker, shaky()).outcome).toBe('damaged');
  });

  test('次に自分が行動すると解ける。眠って動けなかったときも解ける', () => {
    engine.useMove(attacker, defender, glaiveRush());
    engine.useMove(attacker, defender, tackle());
    expect(attacker.wideOpen).toBe(false);

    engine.useMove(attacker, defender, glaiveRush());
    attacker.applySleep(2);
    engine.useMove(attacker, defender, tackle());
    expect(attacker.wideOpen).toBe(false);
  });

  test('外れた・防がれた・効かなかったときは無防備にならない', () => {
    defender.protecting = true;
    engine.useMove(attacker, defender, glaiveRush());
    expect(attacker.wideOpen).toBe(false);

    const fairy = makePokemon({ name: 'フェアリー', types: ['fairy'] });
    field(engine, attacker, fairy);
    engine.useMove(attacker, fairy, glaiveRush());
    expect(attacker.wideOpen).toBe(false);
  });

  test('交代すると解ける', async () => {
    const a = [makePokemon({ name: 'セグレイブ', moves: [glaiveRush()] }), makePokemon({ name: '控えA', moves: [tackle()] })];
    const b = [makePokemon({ name: '相手', moves: [tackle()] })];
    const session = await BattleSession.start(a, b, { rng: fixedRandom(0.9) });
    playTurn(session, useMove(0), useMove(0));
    expect(session.fork().activeA.wideOpen).toBe(true);

    playTurn(session, switchTo(1), useMove(0));
    expect(a[0].wideOpen).toBe(false);
  });
});

describe('ぼうふう（天候で変わる命中率・こんらん）', () => {
  // 命中 → 急所 → ダメージの揺れ → こんらんするか → こんらんの長さ の順に乱数を引く。
  const hit = (accuracyRoll: number, confusionRoll: number, length = 0) => [accuracyRoll, 0.9, 0.9, confusionRoll, length];

  function setup(rolls: number[]): { engine: BattleEngine; attacker: Pokemon; defender: Pokemon } {
    const engine = new BattleEngine({ rng: scriptedRandom(rolls) });
    const attacker = makePokemon({ name: 'ペリッパー', types: ['water', 'flying'] });
    const defender = makePokemon({ name: '相手' });
    field(engine, attacker, defender);
    return { engine, attacker, defender };
  }

  test('天候なしは命中70、晴れは50、雨は必中', () => {
    const outcome = (weather: BattleEngine['weather'], roll: number) => {
      const { engine, attacker, defender } = setup(hit(roll, 0.99));
      engine.weather = weather;
      engine.weatherTurnsLeft = 5;
      return engine.useMove(attacker, defender, hurricane()).outcome;
    };
    expect(outcome(null, 0.69)).toBe('damaged');
    expect(outcome(null, 0.71)).toBe('failed');
    expect(outcome('sun', 0.49)).toBe('damaged');
    expect(outcome('sun', 0.51)).toBe('failed');
    expect(outcome('sand', 0.69)).toBe('damaged');
    expect(outcome('rain', 0.99)).toBe('damaged');
  });

  test('30%の確率で相手をこんらんさせる', () => {
    const yes = setup(hit(0, 0.29));
    yes.engine.useMove(yes.attacker, yes.defender, hurricane());
    expect(yes.defender.isConfused).toBe(true);

    const no = setup(hit(0, 0.3));
    no.engine.useMove(no.attacker, no.defender, hurricane());
    expect(no.defender.isConfused).toBe(false);
  });

  test('みがわり・ミストフィールド（接地）・ちからずくでは、こんらんしない', () => {
    const substitute = setup(hit(0, 0));
    substitute.defender.substituteHP = 100;
    substitute.engine.useMove(substitute.attacker, substitute.defender, hurricane());
    expect(substitute.defender.isConfused).toBe(false);

    const misty = setup(hit(0, 0));
    misty.engine.field.terrain = 'misty-terrain';
    misty.engine.useMove(misty.attacker, misty.defender, hurricane());
    expect(misty.defender.isConfused).toBe(false);

    const sheerForce = setup(hit(0, 0));
    sheerForce.attacker.ability = 'sheer-force';
    sheerForce.engine.useMove(sheerForce.attacker, sheerForce.defender, hurricane());
    expect(sheerForce.defender.isConfused).toBe(false);
    expect(hasSecondaryEffect(hurricane())).toBe(true);
  });

  test('こんらんの長さは1〜4回の行動。既にこんらんしていれば上書きしない', () => {
    for (const [roll, actions] of [[0, 1], [0.25, 2], [0.5, 3], [0.99, 4]]) {
      const { engine, attacker, defender } = setup(hit(0, 0, roll));
      engine.useMove(attacker, defender, hurricane());
      expect(defender.confusionTurnsLeft).toBe(actions);
    }
    const again = setup(hit(0, 0, 0.99));
    again.defender.applyConfusion(1);
    again.engine.useMove(again.attacker, again.defender, hurricane());
    expect(again.defender.confusionTurnsLeft).toBe(1);
  });
});

describe('こんらん', () => {
  function setup(rolls: number[], over: Parameters<typeof makePokemon>[0] = {}): { engine: BattleEngine; confused: Pokemon; other: Pokemon } {
    const engine = new BattleEngine({ rng: scriptedRandom(rolls) });
    const confused = makePokemon({ name: 'こんらん中', ...over });
    const other = makePokemon({ name: '相手' });
    field(engine, confused, other);
    confused.applyConfusion(1);
    return { engine, confused, other };
  }

  test('1/3 の確率で自分を攻撃し、技は出ない（PPも減らない）', () => {
    // 自傷の判定 → ダメージの揺れ（上限）。威力40・攻撃100/防御100・レベル50 → 19。
    const { engine, confused, other } = setup([0.33, 0.99]);
    const move = tackle();

    expect(engine.useMove(confused, other, move)).toEqual({ outcome: 'failed', reason: 'confused' });
    expect(confused.maxHP - confused.currentHP).toBe(19);
    expect(other.currentHP).toBe(other.maxHP);
    expect(move.pp).toBe(35);
  });

  test('自傷しなければ技が出る。決まった回数だけ判定した後、次の行動で治る', () => {
    const { engine, confused, other } = setup([0.34, 0.9, 0.9, 0.9, 0.9]);
    expect(engine.useMove(confused, other, tackle()).outcome).toBe('damaged');
    expect(confused.isConfused).toBe(true);
    expect(engine.useMove(confused, other, tackle()).outcome).toBe('damaged');
    expect(confused.isConfused).toBe(false);
  });

  test('眠っている間は、こんらんの残り回数が減らない', () => {
    const { engine, confused, other } = setup([0.9]);
    confused.applySleep(2);
    engine.useMove(confused, other, tackle());
    expect(confused.confusionTurnsLeft).toBe(1);
  });

  test('自傷は能力ランクで変わり、やけど・ちからもちでは変わらない', () => {
    const damage = (prepare: (pokemon: Pokemon) => void) => {
      const { engine, confused, other } = setup([0, 0.99]);
      prepare(confused);
      engine.useMove(confused, other, tackle());
      return confused.maxHP - confused.currentHP;
    };
    expect(damage((pokemon) => pokemon.modifyStatStage('ATK', 2))).toBe(37);
    expect(damage((pokemon) => pokemon.modifyStatStage('DEF', 2))).toBe(10);
    expect(damage((pokemon) => { pokemon.statusState = { kind: 'burn' }; })).toBe(19);
    expect(damage((pokemon) => { pokemon.ability = 'huge-power'; })).toBe(19);
  });

  test('自傷はみがわりでなく本体が受け、きあいのタスキでは耐えられない', () => {
    const { engine, confused, other } = setup([0, 0.99], { hp: 10, item: 'focus-sash' });
    confused.substituteHP = 100;
    engine.useMove(confused, other, tackle());
    expect(confused.isFainted).toBe(true);
    expect(confused.substituteHP).toBe(100);
  });

  test('ばけのかわは自傷を1回防ぎ、最大HPの1/8だけ受ける', () => {
    const { engine, confused, other } = setup([0, 0.99], { ability: 'disguise', hp: 80 });
    engine.useMove(confused, other, tackle());
    expect(confused.disguiseBroken).toBe(true);
    expect(confused.currentHP).toBe(70);
  });

  test('溜め技を撃つターンに自傷すると、溜めは失われる', () => {
    const { engine, confused, other } = setup([0, 0.99]);
    confused.chargingMoveName = 'エレクトロビーム';
    expect(engine.useMove(confused, other, electroShot())).toEqual({ outcome: 'failed', reason: 'confused' });
    expect(confused.chargingMoveName).toBeNull();
  });

  test('ラムのみで治る', () => {
    const { engine, confused, other } = setup([0.9], { item: 'lum-berry' });
    engine.endTurn([confused], [other]);
    expect(confused.isConfused).toBe(false);
    expect(confused.itemUsed).toBe(true);
  });

  test('交代で治り、バトンタッチなら交代先に引き継ぐ', async () => {
    const batonPass = createMove({ name: 'バトンタッチ', type: 'normal', category: 'status', pp: 40, pivot: true, passStats: true });
    const start = () => BattleSession.start(
      [makePokemon({ name: '先頭', speed: 200, moves: [batonPass] }), makePokemon({ name: '控え', moves: [tackle()] })],
      [makePokemon({ name: '相手', moves: [calmMind()] })],
      { rng: fixedRandom(0.9) },
    );

    const switched = await start();
    switched.activeA.applyConfusion(3);
    playTurn(switched, switchTo(1), useMove(0));
    expect(switched.teamA[0].isConfused).toBe(false);
    expect(switched.activeA.isConfused).toBe(false);

    const passed = await start();
    passed.activeA.applyConfusion(3);
    passed.beginTurn();
    passed.applyTurn(useMove(0), useMove(0));
    passed.applyPivotSwitch(0, switchTo(1));
    expect(passed.activeA.name).toBe('控え');
    expect(passed.activeA.confusionTurnsLeft).toBe(2); // バトンタッチを出すときの判定で1回使っている
    expect(passed.fork().activeA.confusionTurnsLeft).toBe(2);
  });
});

describe('おきみやげ', () => {
  let attacker: Pokemon;
  let defender: Pokemon;
  let engine: BattleEngine;

  beforeEach(() => {
    engine = new BattleEngine({ rng: fixedRandom(0.9) });
    attacker = makePokemon({ name: '使用者' });
    defender = makePokemon({ name: '相手' });
    field(engine, attacker, defender);
  });

  test('相手の攻撃・特攻を2段階下げて、使用者は倒れる（きあいのタスキでも耐えない）', () => {
    attacker.item = 'focus-sash';
    expect(engine.useMove(attacker, defender, memento()).outcome).toBe('effect-applied');
    expect(defender.statStages).toMatchObject({ ATK: -2, SPATK: -2 });
    expect(attacker.isFainted).toBe(true);
    expect(attacker.itemUsed).toBe(false);
  });

  test('まもる・みがわりに防がれたときは倒れない', () => {
    defender.protecting = true;
    engine.useMove(attacker, defender, memento());
    expect(attacker.isFainted).toBe(false);

    defender.protecting = false;
    defender.substituteHP = 50;
    engine.useMove(attacker, defender, memento());
    expect(attacker.isFainted).toBe(false);
    expect(defender.statStages.ATK).toBe(0);
  });

  test('クリアボディで能力が下がらなくても倒れる', () => {
    defender.ability = 'clear-body';
    engine.useMove(attacker, defender, memento());
    expect(defender.statStages.ATK).toBe(0);
    expect(attacker.isFainted).toBe(true);
  });

  test('マジックミラーでは跳ね返らない', () => {
    defender.ability = 'magic-bounce';
    engine.useMove(attacker, defender, memento());
    expect(defender.statStages.ATK).toBe(-2);
    expect(attacker.isFainted).toBe(true);
    expect(defender.isFainted).toBe(false);
  });

  test('最後の1体が使うと負けになる', async () => {
    const session = await BattleSession.start(
      [makePokemon({ name: '使用者', speed: 200, moves: [memento()] })],
      [makePokemon({ name: '相手', moves: [tackle()] })],
      { rng: fixedRandom(0.9) },
    );
    playTurn(session, useMove(0), useMove(0));
    expect(session.winner()).toBe(1);
  });
});

describe('技の複製とダメージの見積もり', () => {
  const environment = (weather: DamageEnvironment['weather'] = null): DamageEnvironment =>
    ({ weather, terrain: null, reflect: 0, lightScreen: 0, auroraVeil: 0, faintedAllies: 0 });

  test('複製しても効果の指定が残る', () => {
    expect(cloneMove(electroShot())).toMatchObject({ chargesFirst: true, chargeSkipWeather: 'rain' });
    expect(cloneMove(glaiveRush())).toMatchObject({ leavesWideOpen: true });
    expect(cloneMove(hurricane())).toMatchObject({ confusionChance: 30, accuracyInWeather: { rain: 'always', sun: 50 } });
    expect(cloneMove(memento())).toMatchObject({ userFaints: true });
  });

  test('溜めが要るターンのダメージは0（相性は残す）。雨と、溜め終わった後は当たる', () => {
    const attacker = makePokemon();
    const defender = makePokemon({ name: '相手', types: ['water'] });

    const dry = estimateDamage(attacker, defender, electroShot(), environment());
    expect(dry).toMatchObject({ fraction: 0, koChance: 0, effectiveness: 2 });
    const rain = estimateDamage(attacker, defender, electroShot(), environment('rain'));
    expect(rain.fraction).toBeGreaterThan(0);

    attacker.modifyStatStage('SPATK', 1);
    attacker.chargingMoveName = 'エレクトロビーム';
    expect(estimateDamage(attacker, defender, electroShot(), environment()).fraction).toBeCloseTo(rain.fraction);
  });

  test('ぼうふうの命中率は天候で変わり、無防備の相手には必中・2倍になる', () => {
    const attacker = makePokemon();
    const defender = makePokemon({ name: '相手' });
    const at = (weather: DamageEnvironment['weather']) => estimateDamage(attacker, defender, hurricane(), environment(weather)).fraction;
    const sure = at('rain');
    expect(at(null)).toBeCloseTo(sure * 0.7);
    expect(at('sun')).toBeCloseTo(sure * 0.5);

    defender.wideOpen = true;
    expect(at(null) / sure).toBeGreaterThan(1.95);
  });
});
