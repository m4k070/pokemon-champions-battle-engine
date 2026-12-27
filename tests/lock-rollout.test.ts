import { Pokemon } from '../src/pokemon.js';
import { createMove } from '../src/move.js';
import { BattleSession } from '../src/battle-runner.js';
import { SeededRandom } from '../src/rng.js';
import { ValueSearchBattleAgent } from '../src/ai/value-search-agent.js';
import { hideOpponent, isBeforeLock, rolloutWinRates } from '../src/ai/lock-rollout.js';
import type { BattleAgent } from '../src/ai/battle-agent.js';
import type { Belief } from '../src/ai/opponent-belief.js';
import type { AgentAction, TypeName } from '../src/types.js';

// 試し打ち（こだわり系で技が固定される前だけ、候補手を最後まで打って比べる）。

const stats = { HP: 100, ATK: 100, DEF: 100, SPATK: 100, SPDEF: 100, SPEED: 100 };
const attack = (name: string, type: TypeName, power = 80) =>
  createMove({ name, type, power, accuracy: 100, pp: 16, category: 'physical' });

function makePokemon(name: string, types: TypeName[], moves: ReturnType<typeof createMove>[], item: Pokemon['item'] = null, ability: Pokemon['ability'] = 'none'): Pokemon {
  return new Pokemon({ name, types, ability, item, baseStats: stats, moves });
}

class Fixed implements BattleAgent {
  constructor(private readonly action: AgentAction) {}
  async selectLead(team: Pokemon[]) {
    return team[0]!;
  }
  async selectAction() {
    return { action: this.action };
  }
}

const move = (moveIndex: number): AgentAction => ({ type: 'move', moveIndex, target: 0 });

// 相手の構築の型の候補: 先発は水、控えはゴースト（ノーマル技が効かない）。
const belief: Belief = new Map([
  ['water-mon', [{ moves: [attack('みず技', 'water')] as never, item: null, ability: 'none' }]],
  ['ghost-mon', [{ moves: [attack('ゴースト技', 'ghost')] as never, item: null, ability: 'none' }]],
]);
const waterMon = () => makePokemon('water-mon', ['water'], [attack('みず技', 'water')]);
const ghostMon = () => makePokemon('ghost-mon', ['ghost'], [attack('ゴースト技', 'ghost')]);

// 先発には どちらの技も等倍で、威力はノーマル技が上。控えのゴーストにはノーマル技が効かない。
const lockable = (item: Pokemon['item'] = 'choice-scarf') =>
  makePokemon('scarf-mon', ['normal'], [attack('ノーマル技', 'normal', 100), attack('あく技', 'dark', 90)], item);

async function start(self: Pokemon[], opponent: Pokemon[]) {
  return BattleSession.start(self, opponent, { rng: new SeededRandom(3), information: 'partial', opponentStats: 'belief', beliefs: [belief, belief] });
}

describe('試し打ちを使う手番', () => {
  test('こだわり系を持ち、技がまだ固定されていないときだけ', async () => {
    const session = await start([lockable()], [waterMon()]);
    expect(isBeforeLock(session.getContext(0))).toBe(true);
    await session.playTurn(new Fixed(move(0)), new Fixed(move(0)));
    expect(session.activeA.lockedMove).toBe(0);
    expect(isBeforeLock(session.getContext(0))).toBe(false);

    const other = await start([lockable('leftovers')], [waterMon()]);
    expect(isBeforeLock(other.getContext(0))).toBe(false);
  });
});

describe('ValueSearchBattleAgent の lockRollout', () => {
  // V は手の違いを見分けないので、下敷きの v1 の手（目の前に一番効く技）になる。
  const evaluate = () => 0.5;
  const agent = (opponentRoster?: Pokemon[]) => new ValueSearchBattleAgent(new SeededRandom(1), {
    evaluate, fairness: 'fair', opponentMode: 'setwise', trustMargin: 0.05,
    ...(opponentRoster === undefined ? {} : { lockRollout: { opponentRoster } }),
  });

  test('固定された後に通らなくなる技でなく、控えにも通る技を選ぶ', async () => {
    const session = await start([lockable()], [waterMon(), ghostMon()]);
    const context = session.getContext(0);
    expect((await agent().selectAction(context)).action).toMatchObject({ type: 'move', moveIndex: 0 });
    const refined = await agent([waterMon(), ghostMon()]).selectAction(context);
    expect(refined.action).toMatchObject({ type: 'move', moveIndex: 1 });
    expect(refined.reasoning).toContain('試し打ち: あく技');
  });

  test('こだわり系でなければ動きは変わらない（試し打ちをしない）', async () => {
    const session = await start([lockable('leftovers')], [waterMon(), ghostMon()]);
    const context = session.getContext(0);
    // 試し打ちをすると、控えを引けない空の見せ合いは例外になる。
    expect(await agent([]).selectAction(context)).toEqual(await agent().selectAction(context));
  });

  test('見せ合いの全員が渡されていなければ、伏せた控えを覗かずに例外にする', async () => {
    const session = await start([lockable()], [waterMon(), ghostMon()]);
    await expect(agent([waterMon()]).selectAction(session.getContext(0))).rejects.toThrow('opponentRoster');
  });
});

describe('試し打ちは相手の伏せた情報を使わない', () => {
  const roster = () => [waterMon(), ghostMon(), makePokemon('grass-mon', ['grass'], [])];

  test('見えない所（技・持ち物・特性・控え）だけが違う相手に、同じ勝率を返す', async () => {
    const rates = async (opponent: Pokemon[]) => {
      const session = await start([lockable()], opponent);
      return rolloutWinRates(session.getContext(0), [move(0), move(1)], { opponentRoster: roster(), rollouts: 12 }, belief, new SeededRandom(5));
    };
    const plain = await rates([waterMon(), ghostMon()]);
    const secret = await rates([
      makePokemon('water-mon', ['water'], [attack('かくとう技', 'fighting', 150), attack('くさ技', 'grass')], 'life-orb', 'huge-power'),
      makePokemon('grass-mon', ['grass'], [attack('くさ技', 'grass', 150)], 'choice-band'),
    ]);
    expect(secret).toEqual(plain);
  });

  test('公開済みの技は元の位置に残し、残りを信念の型で埋める', async () => {
    const opponent = makePokemon('water-mon', ['water'], [attack('ひみつの技', 'fighting'), attack('みず技', 'water')], 'life-orb');
    const wide: Belief = new Map([
      ['water-mon', [{ moves: [attack('みず技', 'water'), attack('こおり技', 'ice')] as never, item: 'leftovers', ability: 'torrent' }]],
    ]);
    const session = await start([lockable()], [opponent, ghostMon()]);
    await session.playTurn(new Fixed(move(1)), new Fixed(move(1)));
    const context = session.getContext(0);
    const fork = session.fork({ rngSeed: 1 });
    hideOpponent(fork, context, 0, wide, roster(), new SeededRandom(1));
    expect(fork.teamB[0]!.moves.map((entry) => entry.name)).toEqual(['こおり技', 'みず技']);
    expect(fork.teamB[0]!.item).toBe('leftovers');
    expect(fork.teamB[0]!.ability).toBe('torrent');
    expect(fork.activeB).toBe(fork.teamB[0]);
    expect(fork.teamB[0]!.currentHP / fork.teamB[0]!.maxHP).toBeCloseTo(opponent.currentHP / opponent.maxHP, 1);
    expect(fork.teamB[1]!.name).not.toBe('water-mon');
    // 本番の対戦は変えない。
    expect(session.teamB[0]!.moves[0]!.name).toBe('ひみつの技');
    expect(session.teamB[1]!.name).toBe('ghost-mon');
  });
});
