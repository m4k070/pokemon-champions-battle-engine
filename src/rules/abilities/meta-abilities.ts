import type { AbilityDefinition } from './types.js';
import { isDamageMove, isPhysicalMove, isStatusMove, targetsOpponent } from '../../move.js';
import type { MoveData } from '../../types.js';
import type { AbilityName } from '../../ability-names.js';
import type { BattleEngine } from '../../battle-engine.js';
import type { Pokemon } from '../../pokemon.js';

// ============================================================
// 上位構築（pokesol.app M-4 トップ5）で使われる特性の実装。
// 効果が既知でエンジンのフックで表現できるものから順に追加する。
// データ出典: data/pokesol-m4-top5-summary.json（2026-08-18 収集）
// ============================================================

// てんねん: 相手の能力変化を無視して攻撃・防御を計算する。
export const UNAWARE: AbilityDefinition = {
  name: 'unaware',
  ignoresOpponentStatChanges: () => true,
};

// さいせいりょく: 場を離れるとき最大HPの1/3回復。
export const REGENERATOR: AbilityDefinition = {
  name: 'regenerator',
  onSwitchOut: ({ pokemon, engine }) => {
    const heal = Math.floor(pokemon.maxHP / 3);
    pokemon.heal(heal);
    engine.log.push(`${pokemon.name}はさいせいりょくで${heal}回復した`);
  },
};

// さめはだ: 接触技を受けたとき、攻撃者に「攻撃者の」最大HPの1/8ダメージ（本編仕様）。
export const ROUGH_SKIN: AbilityDefinition = {
  name: 'rough-skin',
  onDamaged: ({ defender, attacker, move, engine }) => {
    if (isDamageMove(move) && move.contact && attacker !== defender) {
      const damage = Math.max(1, Math.floor(attacker.maxHP / 8));
      attacker.takeDamage(damage);
      // takeDamage は engine なしで呼ぶためログはこちらで出す。
      engine.log.push(`${attacker.name}は${defender.name}のさめはだで${damage}のダメージを受けた`);
    }
  },
};

// かそく: 毎ターン終了時に素早さが1段階上がる。
export const SPEED_BOOST: AbilityDefinition = {
  name: 'speed-boost',
  onEndTurn: ({ pokemon, engine }) => {
    const changed = pokemon.modifyStatStage('SPEED', 1);
    if (changed !== 0) {
      engine.log.push(`${pokemon.name}のかそくで素早さが上がった`);
    }
  },
};

// テクニシャン: 威力60以下の技の威力が1.5倍になる。
export const TECHNICIAN: AbilityDefinition = {
  name: 'technician',
  modifyMovePower: ({ value }) => (value <= 60 ? Math.floor(value * 1.5) : value),
};

// 「こうげき」の実数値で計算する技か（物理技。ボディプレスはぼうぎょで計算するので除く）。
function usesAttackStat(move: MoveData): boolean {
  return isPhysicalMove(move) && !(isDamageMove(move) && move.usesDefenseForAttack);
}

// ちからもち: こうげきの実数値が2倍になる。とくこうには掛からない（本編仕様）。
export const HUGE_POWER: AbilityDefinition = {
  name: 'huge-power',
  modifyAttack: ({ move, value }) => (usesAttackStat(move) ? value * 2 : value),
};

// ヨガパワー: ちからもちと同じく、こうげきの実数値が2倍になる（メガチャーレム）。
export const PURE_POWER: AbilityDefinition = {
  name: 'pure-power',
  modifyAttack: ({ move, value }) => (usesAttackStat(move) ? value * 2 : value),
};

// じきゅうりょく: 攻撃を受けるたびに防御が1段階上がる。
export const STAMINA: AbilityDefinition = {
  name: 'stamina',
  onDamaged: ({ defender, engine }) => {
    const changed = defender.modifyStatStage('DEF', 1);
    if (changed !== 0) {
      engine.log.push(`${defender.name}のじきゅうりょくで防御が上がった`);
    }
  },
};

// あついしぼう: ほのお・こおりタイプの技のダメージが半減する。
export const THICK_FAT: AbilityDefinition = {
  name: 'thick-fat',
  onDamaged: ({ move, damage }) => {
    if (move.type === 'fire' || move.type === 'ice') {
      return Math.floor(damage / 2);
    }
  },
};

// がんじょう: HP満タン時に一撃で倒されるダメージをHP1で耐える。
export const STURDY: AbilityDefinition = {
  name: 'sturdy',
  onDamaged: ({ defender, damage }) => {
    if (defender.currentHP === defender.maxHP && damage >= defender.currentHP) {
      return defender.currentHP - 1;
    }
  },
};

// ふゆう: 地面タイプの技を無効化する。
export const LEVITATE: AbilityDefinition = {
  name: 'levitate',
  blocksMove: (move: MoveData) => move.type === 'ground',
};

// ノーガード: 互いの技が必中になる（命中判定は battle-engine 側で直接参照）。
export const NO_GUARD: AbilityDefinition = {
  name: 'no-guard',
};

// シェルアーマー: 急所に当たらない（急所判定をスキップする）。
export const SHELL_ARMOR: AbilityDefinition = {
  name: 'shell-armor',
  preventsCriticalHits: () => true,
};

// ふみん: ねむりにならない。
export const INSOMNIA: AbilityDefinition = {
  name: 'insomnia',
};

// シンクロ: 相手の状態異常を跳ね返す（現状は定義のみ。状態異常付与処理への組み込みは未実装）。
export const SYNCHRONIZE: AbilityDefinition = {
  name: 'synchronize',
};

// バトルスイッチ: 攻撃技を使うとブレードフォルムになる。
// シールドフォルムへの復帰はキングシールド使用時（restoresShieldForm 技）に
// battle-engine 側で行う。フォルム別の種族値は Pokemon.formStats 側で指定する。
export const BATTLE_SWITCH: AbilityDefinition = {
  name: 'battle-switch',
  onMoveUsed: ({ attacker, engine }) => {
    if (attacker.form !== 'blade') {
      attacker.setForm('blade');
      engine.log.push(`${attacker.name}はブレードフォルムになった`);
    }
  },
};

// ミラーアーマー: 相手から受ける能力低下をその相手に反射する。
// 反射処理は battle-engine の applyTargetStatChange 側で name 判定して行う。
export const MIRROR_ARMOR: AbilityDefinition = {
  name: 'mirror-armor',
};

// かげふみ: 相手の交代を阻止する（ゴーストタイプは無効、瀕死交代・pivot交代は防げない）。
// 判定は battle-runner の通常交代処理側で name 判定して行う。
export const SHADOW_TAG: AbilityDefinition = {
  name: 'shadow-tag',
};

// ピンチ時1.5倍特性（げきりゅう/しんりょく/もうか）: HPが1/3以下のとき、
// 対応タイプの技の威力が1.5倍になる。
// 対応タイプは name から引けるように PINCH_TYPE_MAP を export する。
export const PINCH_TYPE_MAP: Record<string, MoveData['type']> = {
  'torrent': 'water',
  'overgrow': 'grass',
  'blaze': 'fire',
};

const makePinchAbility = (name: AbilityName, type: MoveData['type']): AbilityDefinition => ({
  name,
  modifyMovePower: ({ pokemon, move, value }) => {
    if (pokemon.currentHP <= Math.floor(pokemon.maxHP / 3) && move.type === type) {
      return Math.floor(value * 1.5);
    }
    return value;
  },
});

export const TORRENT: AbilityDefinition = makePinchAbility('torrent', 'water');
export const OVERGROW: AbilityDefinition = makePinchAbility('overgrow', 'grass');
export const BLAZE: AbilityDefinition = makePinchAbility('blaze', 'fire');

// マジシャン: 攻撃技を命中させた相手の持ち物を奪う（自分の持ち物が空のときのみ）。
export const MAGICIAN: AbilityDefinition = {
  name: 'magician',
  onMoveUsed: ({ attacker, defender, engine }) => {
    if (attacker.item === null && defender.item !== null) {
      const stolen = defender.item;
      attacker.item = defender.item;
      defender.item = null;
      engine.log.push(`${attacker.name}はマジシャンで${stolen}を奪った`);
    }
  },
};

// せいしんりょく: ひるまない（エンジンにひるみ機構が無いため現状は定義のみ）。
export const INNER_FOCUS: AbilityDefinition = {
  name: 'inner-focus',
};

// とびだすハバネロ: 攻撃技でダメージを受けたとき、攻撃者をやけどにする（100%）。
// フレイムボディ(ほのおのからだ)と違い、特殊技でも発動する。
// やけど状態の相手・ほのおタイプの相手には発動しない。
export const SPICY_SPRAY: AbilityDefinition = {
  name: 'spicy-spray',
  onDamaged: ({ attacker, move, engine }) => {
    if (isStatusMove(move)) return;
    if (attacker.status) return;
    if (attacker.types.includes('fire')) return;
    attacker.applyStatus('burn', engine.rng);
  },
};

// エレキメイカー: 入場時にエレキフィールドを展開する（5ターン。グランドコート持ちなら8ターン）。
// でんき技の威力1.3倍・ねむり無効はフィールドの効果なので、battle-engine 側で field.terrain を参照して実装する。
export const ELECTRIC_SURGE: AbilityDefinition = {
  name: 'electric-surge',
  onSwitchIn: ({ pokemon, engine }) => {
    if (engine.field.terrain === 'electric-terrain') return;
    engine.setTerrainFromAbility('electric-terrain', engine.terrainTurnsFor(pokemon));
    engine.log.push(`${pokemon.name}のエレキメイカーでエレキフィールドが発動した！`);
  },
};

// ばけのかわ: 受けた技のダメージを1回だけ無効化し、代わりに最大HPの1/8を受ける（第8世代以降）。
// 本編のフォルムチェンジは種族値が変わらないため、ここでは無効化とログだけを扱う。
// 1/8でHPが0になればそのままひんしになる（本編仕様。Bulbapedia "Disguise" を 2026-10-19 に確認）。
// 一度割れるとバトル中は元に戻らない（交代しても復活しない）。
// タイプ無効の技では発動しない（battle-engine 側が実ダメージ > 0 のときだけ onDamaged を呼ぶ）。
// こんらんの自傷ダメージも同じように1回防ぐ（出典: docs/WORK_ORDER_2026-10-18.md の T8）。
// 自傷は「攻撃者の技」ではないので onDamaged を通らず、battle-engine が breakDisguise を直接呼ぶ。
export function breakDisguise(defender: Pokemon, damage: number, engine: BattleEngine): number {
  if (defender.disguiseBroken) return damage;
  defender.disguiseBroken = true;
  engine.observeAbility(defender);
  engine.log.push(`${defender.name}のばけのかわが身代わりになった！`);
  // 切り捨て、最低1。端数は本編どおり切り捨てる。
  return Math.max(1, Math.floor(defender.maxHP / 8));
}

export const DISGUISE: AbilityDefinition = {
  name: 'disguise',
  onDamaged: ({ defender, damage, engine }) => breakDisguise(defender, damage, engine),
};

// おうごんのからだ: 相手からの変化技を無効化する（ダメージ技は通る）。
// TODO: 出典確認（ステルスロック等フィールドを対象にする変化技を無効化するかは未確認）
export const GOOD_AS_GOLD: AbilityDefinition = {
  name: 'good-as-gold',
  blocksMove: (move) => isStatusMove(move) && targetsOpponent(move),
};

// はどうのぼうご: 接触技で受けるダメージを半減する（メガルカリオZの特性）。
// チャンピオンズ固有の特性で公式の英語名は未確認のため、エンジン名を aura-guard とする。
export const AURA_GUARD: AbilityDefinition = {
  name: 'aura-guard',
  onDamaged: ({ move, damage }) => (isDamageMove(move) && move.contact ? Math.floor(damage / 2) : damage),
};

// サイコメイカー: 入場時にサイコフィールドを展開する（5ターン。グランドコート持ちなら8ターン）。
// フィールドの効果（エスパー技1.3倍・先制技の無効化）は battle-engine 側が field.terrain を見て行う。
export const PSYCHIC_SURGE: AbilityDefinition = {
  name: 'psychic-surge',
  onSwitchIn: ({ pokemon, engine }) => {
    engine.setTerrainFromAbility('psychic-terrain', engine.terrainTurnsFor(pokemon));
    engine.log.push(`${pokemon.name}のサイコメイカーでサイコフィールドが発動した！`);
  },
};

// きれあじ: 切る技の威力1.5倍（本編仕様。メガアブソルZの特性）。
// 切る技は、チャンピオンズで覚えるものを名前で持つ。
const SLICING_MOVE_NAMES = new Set([
  'つばめがえし', 'エアカッター', 'エアスラッシュ', 'アクアカッター', 'クロスポイズン', 'つじぎり',
  'サイコカッター', 'リーフブレード', 'はっぱカッター', 'シェルブレード', 'せいなるつるぎ', 'ひけんちえなみ', 'ひけん・ちえなみ',
  'きりさく', 'シザークロス', 'ソーラーブレード', 'ドゲザン',
  // チャンピオンズで切る技に加わったもの（出典: serebii.net/pokemonchampions/updatedattacks.shtml）。
  'ブレイククロー', 'シャドークロー', 'ドラゴンクロー', 'crush-claw', 'shadow-claw', 'dragon-claw',
  'aerial-ace', 'air-cutter', 'air-slash', 'aqua-cutter', 'cross-poison', 'night-slash', 'psycho-cut',
  'leaf-blade', 'razor-leaf', 'razor-shell', 'sacred-sword', 'ceaseless-edge', 'slash', 'x-scissor',
  'solar-blade', 'kowtow-cleave',
]);
export const SHARPNESS: AbilityDefinition = {
  name: 'sharpness',
  modifyMovePower: ({ move, value }) => (SLICING_MOVE_NAMES.has(move.name) ? Math.floor(value * 1.5) : value),
};

// すいほう: みず技の威力2倍、受けるほのお技のダメージ半減、やけどにならない（本編仕様）。
// やけどの無効化は battle-engine の blocksStatusByAbility 側で行う。
export const WATER_BUBBLE: AbilityDefinition = {
  name: 'water-bubble',
  modifyMovePower: ({ move, value }) => (move.type === 'water' ? value * 2 : value),
  onDamaged: ({ move, damage }) => (move.type === 'fire' ? Math.floor(damage / 2) : damage),
};

// グラスメイカー: 入場時にグラスフィールドを展開する（5ターン。グランドコート持ちなら8ターン）。
// フィールドの効果（くさ技1.3倍・じしん等の半減・毎ターンの回復・グラススライダーの先制）は
// battle-engine 側が field.terrain を見て行う。
export const GRASSY_SURGE: AbilityDefinition = {
  name: 'grassy-surge',
  onSwitchIn: ({ pokemon, engine }) => {
    engine.setTerrainFromAbility('grassy-terrain', engine.terrainTurnsFor(pokemon));
    engine.log.push(`${pokemon.name}のグラスメイカーでグラスフィールドが発動した！`);
  },
};

// すいすい: 雨のとき素早さが2倍になる（速度計算は battle-engine の calculateSpeed 側で判定）。
export const SWIFT_SWIM: AbilityDefinition = {
  name: 'swift-swim',
};

// おやこあい: 攻撃技が2回ヒットする（2回目は威力1/4）。
// ヒット処理は battle-engine の攻撃ループ側で name 判定して行う。
export const PARENTAL_BOND: AbilityDefinition = {
  name: 'parental-bond',
};

// マルチスケイル: HP満タン時に受けるダメージが半減する。
export const MULTISCALE: AbilityDefinition = {
  name: 'multiscale',
  onDamaged: ({ defender, damage }) => {
    if (defender.currentHP >= defender.maxHP) {
      return Math.floor(damage / 2);
    }
  },
};

// 適応力: タイプ一致技の威力が1.5倍ではなく2倍になる。
// STAB計算は battle-engine の useMove 側で name 判定して行う。
export const ADAPTABILITY: AbilityDefinition = {
  name: 'adaptability',
};

// スカイスキン: ノーマル技がひこう技になる（威力1.2倍）。
// 技タイプ変換は battle-engine の useMove 側で name 判定して行う。
export const AERILATE: AbilityDefinition = {
  name: 'aerilate',
};

// フェアリースキン: ノーマル技がフェアリー技になる（威力1.2倍）。
export const PIXILATE: AbilityDefinition = {
  name: 'pixilate',
};

// フリーズスキン: ノーマル技がこおり技になる（威力1.2倍）。
export const REFRIGERATE: AbilityDefinition = {
  name: 'refrigerate',
};

// かたやぶり: 攻撃時に相手の特性を無視する（がんじょう・あついしぼう・マルチスケイル等）。
// 判定は battle-engine の攻撃処理側で name 判定して行う。
export const MOLD_BREAKER: AbilityDefinition = {
  name: 'mold-breaker',
};

// マジックミラー: 変化技を跳ね返す（対象を入れ替えて再適用）。
// 判定は battle-engine の useMove 側で name 判定して行う。
export const MAGIC_BOUNCE: AbilityDefinition = {
  name: 'magic-bounce',
};

// へんげんじざい: 場に出た時とメガシンカした後に1回だけ、次に使う技のタイプに変わる
// （単一タイプになる）。それ以外のタイプ変化は起きない（技ごとには発動しない）。
// proteanChanged は switchIn() とメガシンカ時に false へ戻す。
export const PROTEAN: AbilityDefinition = {
  name: 'protean',
  onMoveUsed: ({ attacker, move, engine }) => {
    if (attacker.proteanChanged) return; // 今回の登場（メガシンカ後を含む）では既に変化済み
    attacker.proteanChanged = true;
    if (attacker.types.length === 1 && attacker.types[0] === move.type) return; // 既に技タイプなら変化しない
    attacker.types = [move.type];
    engine.log.push(`${attacker.name}は${move.type}タイプになった`);
  },
};

// つめかえなし: 接触技の威力が1.3倍になる。
export const TOUGH_CLAWS: AbilityDefinition = {
  name: 'tough-claws',
  modifyMovePower: ({ move, value }) => (isDamageMove(move) && move.contact ? Math.floor(value * 1.3) : value),
};

// すなふぶき: すなあらし中、いわ・じめん・はがねタイプの技の威力が1.3倍になる。
export const SAND_FORCE: AbilityDefinition = {
  name: 'sand-force',
  modifyMovePower: ({ move, value, engine }) => {
    if (engine.weather === 'sand' && (move.type === 'rock' || move.type === 'ground' || move.type === 'steel')) {
      return Math.floor(value * 1.3);
    }
    return value;
  },
};

// ひらいしん: でん技をかわりに受け、特攻を1段階上げる。
// blocksMove ででん技を無効化すると onDamaged は呼ばれないため、
// SpAtk上昇も blocksMove 内で直接行う。
export const LIGHTNING_ROD: AbilityDefinition = {
  name: 'lightning-rod',
  blocksMove: (move: MoveData) => move.type === 'electric',
  // onDamaged は blocksMove=true の場合呼ばれないため、
  // SpAtk上昇は engine 側で wiring する代わりに、
  // blocksMove の結果を受けた側の useMove 内で SpAtk+1 を適用する必要がある。
  // 簡易化: blocksMove は boolean のみ返すため、SpAtk上昇は別途 wiring する。
};

// くだけるよろい: 物理技でダメージを受けたとき、防御が1段階下がり、素早さが2段階上がる。
export const WEAK_ARMOR: AbilityDefinition = {
  name: 'weak-armor',
  onDamaged: ({ defender, move, engine }) => {
    if (isPhysicalMove(move)) {
      defender.modifyStatStage('DEF', -1);
      defender.modifyStatStage('SPEED', 2);
      engine.log.push(`${defender.name}のくだけるよろいで防御が下がり、素早さが上がった`);
    }
  },
};

// きもったま: Normal/Fightingタイプの技がゴーストタイプにも有効になる。
// メガミミロップの特性。
export const SCRAPPY: AbilityDefinition = {
  name: 'scrappy',
  modifyTypeEffectiveness: ({ attackType, defenderTypes, effectiveness }) => {
    if (effectiveness === 0 && defenderTypes.includes('ghost')) {
      if (attackType === 'normal' || attackType === 'fighting') {
        return 1.0;
      }
    }
    return effectiveness;
  },
};

// どくげしょう: 物理技でダメージを受けたとき、攻撃者の場にどくびしを設置する。
// 本編の「接触技で30%毒付与」とは異なる、Champions 独自仕様。
export const POISON_POINT: AbilityDefinition = {
  name: 'poison-point',
  onDamaged: ({ defender, attacker, move, engine }) => {
    if (!isPhysicalMove(move)) return;
    // 攻撃者のサイドにどくびしを設置
    const attackerSide = engine.getSide(attacker);
    if (attackerSide === null) return;
    const key = attackerSide === 0 ? 'playerA' : 'playerB';
    if (engine.field.toxicSpikes[key] >= 2) return; // 最大2層
    engine.field.toxicSpikes[key]++;
    engine.log.push(`${defender.name}のどくげしょうで${attacker.name}側の場にどくびしが設置された`);
  },
};

// ---- 2026-10-24 追加: 名前だけだった特性の実装 ----
// エンジン本体（battle-engine）から名前で参照するもの（プレッシャー・クリアボディ・
// フラワーヴェール・ふみん・じゅなん・ようりょくそ・かるわざ）は、ここでは宣言だけ持つ。
// 判定の一元化のため、状態異常・能力低下・素早さの計算は battle-engine 側に集約している。

// プレッシャー: 相手のPP消費が2倍になる（battle-engine の技使用時に判定）。
export const PRESSURE: AbilityDefinition = {
  name: 'pressure',
};

// クリアボディ: 相手からの能力低下を防ぐ（applyTargetStatChange 側で判定）。
export const CLEAR_BODY: AbilityDefinition = {
  name: 'clear-body',
};

// フラワーヴェール: くさタイプの自分・味方を能力低下と状態異常から守る（engine.flowerVeilProtects）。
export const FLOWER_VEIL: AbilityDefinition = {
  name: 'flower-veil',
};

// じゅなん: まひにならない（blocksStatusByAbility）。
export const LIMBER: AbilityDefinition = {
  name: 'limber',
};

// ようりょくそ: 晴れのとき素早さ2倍（calculateSpeed）。
export const CHLOROPHYLL: AbilityDefinition = {
  name: 'chlorophyll',
};

// かるわざ: 持ち物を失うと素早さ2倍（calculateSpeed が itemUsed を見る）。
export const UNBURDEN: AbilityDefinition = {
  name: 'unburden',
};

// そうだいしょう: 場に出たとき、倒れた味方1体につき攻撃・特攻が1段階上がる。
export const SUPREME_OVERLORD: AbilityDefinition = {
  name: 'supreme-overlord',
  onSwitchIn: ({ pokemon, engine }) => {
    const faintedAllies = engine.teamOf(pokemon).filter((ally) => ally !== pokemon && ally.isFainted).length;
    if (faintedAllies === 0) return;
    const attack = pokemon.modifyStatStage('ATK', faintedAllies);
    const spAtk = pokemon.modifyStatStage('SPATK', faintedAllies);
    if (attack !== 0 || spAtk !== 0) {
      engine.log.push(`${pokemon.name}のそうだいしょうで攻撃・特攻が上がった（倒れた味方 ${faintedAllies}体）`);
      engine.observeAbility(pokemon);
    }
  },
};

// あめうけざら: 雨のときターン終了時に最大HPの1/16回復する。
export const RAIN_DISH: AbilityDefinition = {
  name: 'rain-dish',
  onEndTurn: ({ pokemon, engine }) => {
    if (engine.weather !== 'rain' || pokemon.isFainted) return;
    const heal = Math.floor(pokemon.maxHP / 16);
    if (heal <= 0 || pokemon.currentHP >= pokemon.maxHP) return;
    pokemon.heal(heal);
    engine.log.push(`${pokemon.name}はあめうけざらで${heal}回復した`);
    engine.observeAbility(pokemon);
  },
};

// どくげしょう: 物理技でダメージを受けると、相手の場にどくびしを1層置く。
export const TOXIC_DEBRIS: AbilityDefinition = {
  name: 'toxic-debris',
  onDamaged: ({ defender, attacker, move, engine }) => {
    if (!isPhysicalMove(move)) return;
    engine.addToxicSpikes(attacker, 1);
    engine.observeAbility(defender);
  },
};

// ねつこうかん: ほのお技を受けると攻撃が1段階上がる（やけど無効は blocksStatusByAbility）。
export const THERMAL_EXCHANGE: AbilityDefinition = {
  name: 'thermal-exchange',
  onDamaged: ({ defender, move, engine }) => {
    if (move.type !== 'fire') return;
    const changed = defender.modifyStatStage('ATK', 1);
    engine.observeAbility(defender);
    if (changed !== 0) {
      engine.log.push(`${defender.name}はねつこうかんで攻撃が上がった`);
    }
  },
};

// こぼれダネ: くさ技を受けるとグラスフィールドを展開する。
export const SEED_SOWER: AbilityDefinition = {
  name: 'seed-sower',
  onDamaged: ({ defender, move, engine }) => {
    if (move.type !== 'grass') return;
    if (engine.field.terrain === 'grassy-terrain') return;
    engine.setTerrainFromAbility('grassy-terrain', engine.terrainTurnsFor(defender));
    engine.log.push(`${defender.name}のこぼれダネでグラスフィールドが広がった`);
    engine.observeAbility(defender);
  },
};

// でんきにかえる: 攻撃技でダメージを受けると、じゅうでん状態になる（次のでんき技の威力2倍）。
// みがわりが受けたときは発動しない。威力の補正と解除は battle-engine 側（Pokemon.charged）。
export const ELECTROMORPHOSIS: AbilityDefinition = {
  name: 'electromorphosis',
  onDamaged: ({ defender, move, engine }) => {
    if (!isDamageMove(move) || defender.substituteHP > 0) return;
    defender.charged = true;
    engine.log.push(`${defender.name}はでんきにかえるでじゅうでんした`);
    engine.observeAbility(defender);
  },
};

// ちくでん: でんき技を無効化し特攻を上げる（無効化は blocksMove、上昇は battle-engine 側）。
export const VOLT_ABSORB: AbilityDefinition = {
  name: 'volt-absorb',
  blocksMove: (move) => move.type === 'electric',
};

// おみとおし: 場に出たとき相手の持ち物がわかる（battle-runner の switchTo 側で処理）。
export const FRISK: AbilityDefinition = {
  name: 'frisk',
};

// もらいび: ほのお技を無効化し、以後じぶんのほのお技の威力が1.5倍になる。
// 発動中のフラグは Pokemon.flashFireActive（場を離れると解除）。
export const FLASH_FIRE: AbilityDefinition = {
  name: 'flash-fire',
  blocksMove: (move) => move.type === 'fire',
  modifyMovePower: ({ pokemon, move, value }) =>
    pokemon.flashFireActive && move.type === 'fire' ? Math.floor(value * 1.5) : value,
};

// ---- pokedb 上位構築に出るメガの特性（2026-10-31 追加）----
// 効果は PokeAPI の ability の説明文（2026-10-31 取得）による。

// かみつく系の技（がんじょうあご）。カタログは日本語名なので両方の名前で持つ。
const BITING_MOVE_NAMES = new Set([
  'かみつく', 'かみくだく', 'ほのおのキバ', 'こおりのキバ', 'かみなりのキバ', 'どくどくのキバ', 'サイコファング',
  'エラがみ', 'ひっさつまえば', 'くらいつく',
  'bite', 'crunch', 'fire-fang', 'ice-fang', 'thunder-fang', 'poison-fang', 'psychic-fangs',
  'fishious-rend', 'hyper-fang', 'jaw-lock',
]);

// パンチ技（てつのこぶし）。名前に「パンチ」を含む技に加えて、名前に出ないものを持つ。
const PUNCHING_MOVE_NAMES = new Set([
  'スカイアッパー', 'アームハンマー', 'アイスハンマー', 'ダブルパンツァー', 'でんこうそうげき',
  'sky-uppercut', 'hammer-arm', 'ice-hammer', 'double-iron-bash', 'double-shock',
]);

export function isPunchingMove(move: MoveData): boolean {
  return move.name.includes('パンチ') || move.name.includes('punch') || PUNCHING_MOVE_NAMES.has(move.name);
}

// がんじょうあご: かみつく系の技の威力が1.5倍になる（メガサメハダー）。
export const STRONG_JAW: AbilityDefinition = {
  name: 'strong-jaw',
  modifyMovePower: ({ move, value }) => (BITING_MOVE_NAMES.has(move.name) ? Math.floor(value * 1.5) : value),
};

// てつのこぶし: パンチ技の威力が1.2倍になる（メガケケンカニ）。
export const IRON_FIST: AbilityDefinition = {
  name: 'iron-fist',
  modifyMovePower: ({ move, value }) => (isPunchingMove(move) ? Math.floor(value * 1.2) : value),
};

// トランジスタ: でんき技の威力が1.3倍になる（レジエレキ。出典: gamewith.jp/pokemon-champions/591950）。
export const TRANSISTOR: AbilityDefinition = {
  name: 'transistor',
  modifyMovePower: ({ move, value }) => (move.type === 'electric' ? Math.floor(value * 1.3) : value),
};

// Fire Mane: ほのお技の威力が1.5倍になる（メガカエンジシ。Champions/Z-A 独自で、日本語名は未確認）。
export const FIRE_MANE: AbilityDefinition = {
  name: 'fire-mane',
  modifyMovePower: ({ move, value }) => (move.type === 'fire' ? Math.floor(value * 1.5) : value),
};

// サンパワー: にほんばれの間、とくこうが1.5倍になり、ターン終了時に最大HPの1/8を失う（メガヘルガー）。
export const SOLAR_POWER: AbilityDefinition = {
  name: 'solar-power',
  modifyAttack: ({ move, value, engine }) =>
    engine.weather === 'sun' && !isPhysicalMove(move) ? Math.floor(value * 1.5) : value,
  onEndTurn: ({ pokemon, engine }) => {
    if (engine.weather !== 'sun' || pokemon.isFainted) return;
    const damage = Math.max(1, Math.floor(pokemon.maxHP / 8));
    pokemon.takeDamage(damage, engine);
    engine.observeAbility(pokemon);
    engine.log.push(`${pokemon.name}はサンパワーで${damage}のダメージを受けた`);
  },
};

// ぎゃくじょう: 攻撃を受けてHPが半分を下回ると、とくこうが1段階上がる（メガジジーロン）。
// みがわりが受けたときと、その攻撃で倒れるときは発動しない。
export const BERSERK: AbilityDefinition = {
  name: 'berserk',
  onDamaged: ({ defender, move, damage, engine }) => {
    if (!isDamageMove(move) || defender.substituteHP > 0) return;
    const before = defender.currentHP;
    const after = before - damage;
    if (after <= 0 || before * 2 < defender.maxHP || after * 2 >= defender.maxHP) return;
    if (defender.modifyStatStage('SPATK', 1) !== 0) {
      engine.observeAbility(defender);
      engine.log.push(`${defender.name}のぎゃくじょうで特攻が上がった`);
    }
  },
};

// 以下は battle-engine 側で名前を見て処理する（フックで表現できないもの）。
// メガソーラー: 自分の技は、にほんばれの下にいるものとして扱う（メガメガニウム）。
export const MEGA_SOL: AbilityDefinition = { name: 'mega-sol' };
// ドラゴンスキン: ノーマル技がドラゴン技になり、威力1.2倍（メガオーダイル）。
export const DRAGONIZE: AbilityDefinition = { name: 'dragonize' };
// スキルリンク: 連続技が必ず最大回数当たる（メガヘラクロス）。
export const SKILL_LINK: AbilityDefinition = { name: 'skill-link' };
// ちからずく: 追加効果のある技の威力が1.3倍になり、追加効果といのちのたまの反動が無くなる（メガバクーダ）。
export const SHEER_FORCE: AbilityDefinition = { name: 'sheer-force' };
// ふかしのこぶし: 接触技がまもるを貫通する（メガゴルーグ）。
export const UNSEEN_FIST: AbilityDefinition = { name: 'unseen-fist' };
// かんつうドリル: 接触技がまもるを貫通し、本来の1/4のダメージを与える（メガドリュウズ）。
export const PIERCING_DRILL: AbilityDefinition = { name: 'piercing-drill' };
// フィルター: 効果抜群の技のダメージを3/4にする（メガボスゴドラ）。
export const FILTER: AbilityDefinition = { name: 'filter' };
// すりぬけ: 相手の壁（リフレクター・ひかりのかべ・オーロラベール）とみがわりを無視する（メガシャンデラ）。
export const INFILTRATOR: AbilityDefinition = { name: 'infiltrator' };

export const META_ABILITIES: AbilityDefinition[] = [
  PURE_POWER,
  STRONG_JAW,
  IRON_FIST,
  FIRE_MANE,
  SOLAR_POWER,
  BERSERK,
  MEGA_SOL,
  DRAGONIZE,
  SKILL_LINK,
  SHEER_FORCE,
  UNSEEN_FIST,
  PIERCING_DRILL,
  FILTER,
  INFILTRATOR,
  UNAWARE,
  REGENERATOR,
  ROUGH_SKIN,
  SPEED_BOOST,
  TECHNICIAN,
  TRANSISTOR,
  HUGE_POWER,
  STAMINA,
  THICK_FAT,
  STURDY,
  LEVITATE,
  NO_GUARD,
  SHELL_ARMOR,
  INSOMNIA,
  SYNCHRONIZE,
  BATTLE_SWITCH,
  MIRROR_ARMOR,
  SHADOW_TAG,
  TORRENT,
  OVERGROW,
  BLAZE,
  MAGICIAN,
  INNER_FOCUS,
  SPICY_SPRAY,
  ELECTRIC_SURGE,
  PSYCHIC_SURGE,
  GRASSY_SURGE,
  SHARPNESS,
  WATER_BUBBLE,
  DISGUISE,
  GOOD_AS_GOLD,
  AURA_GUARD,
  SWIFT_SWIM,
  PARENTAL_BOND,
  MULTISCALE,
  ADAPTABILITY,
  AERILATE,
  PIXILATE,
  REFRIGERATE,
  MOLD_BREAKER,
  MAGIC_BOUNCE,
  PROTEAN,
  TOUGH_CLAWS,
  SAND_FORCE,
  LIGHTNING_ROD,
  WEAK_ARMOR,
  SCRAPPY,
  POISON_POINT,
  PRESSURE,
  CLEAR_BODY,
  FLOWER_VEIL,
  LIMBER,
  CHLOROPHYLL,
  UNBURDEN,
  SUPREME_OVERLORD,
  RAIN_DISH,
  TOXIC_DEBRIS,
  THERMAL_EXCHANGE,
  SEED_SOWER,
  ELECTROMORPHOSIS,
  VOLT_ABSORB,
  FLASH_FIRE,
  FRISK,
];
