# 実装済みアイテム一覧

`BattleEngine`が実際に効果を処理している持ち物の一覧。
判定は`Pokemon.item`の文字列（PokeAPI準拠のkebab-case英名）で行う。

## 実装済み

### 回復系
| 道具 | ID | 効果 | 実装箇所 |
|------|-----|------|---------|
| たべのこし | `leftovers` | 毎ターン終了時に最大HPの1/16回復 | `end-turn`ハンドラ |
| オボンのみ | `sitrus-berry` | HPが最大の1/2以下のとき最大HPの1/4回復（1回限り） | `end-turn`ハンドラ |

### 耐久系
| 道具 | ID | 効果 | 実装箇所 |
|------|-----|------|---------|
| きあいのタスキ | `focus-sash` | HP満タンから瀕死になる攻撃をHP1で耐える（1回限り） | `apply-damage`ハンドラ |

### 強化系
| 道具 | ID | 効果 | 実装箇所 |
|------|-----|------|---------|
| いのちのたま | `life-orb` | 技の威力1.3倍 / ダメージを与えたターンのみ最大HPの1/10の反動 | `useMove` + `end-turn`ハンドラ |
| こだわりスカーフ | `choice-scarf` | 素早さ1.5倍 + 技固定 | `calculateSpeed` + `Pokemon.lockMove` |
| こだわりハチマキ | `choice-band` | 物理技の威力1.5倍 + 技固定 | `useMove` + `Pokemon.lockMove` |
| こだわりメガネ | `choice-specs` | 特殊技の威力1.5倍 + 技固定 | `useMove` + `Pokemon.lockMove` |

#### こだわり系の技固定について
- 技を出した時点で固定される（命中しなかった場合・特性で無効化された場合も固定される）
- 場を離れると解除される（通常交代・強制交代・pivot技による交代のいずれも`BattleSession.switchTo()`を通る）
- 固定中は`getLegalActions()`が該当技のみを返すため、`RandomBattleAgent`・LLMエージェント双方が自動的に従う

### メガストーン
`MegaEvolutionSystem`が担当。既定は `DEFAULT_MEGA_STONES` の静的テーブル（77種）。`MEGA_STONE_SEEDS`の対応表、または
`MegaEvolutionSystem.fromPokeApi(api)`でPokeAPIから取得する。
メガシンカは技の選択に添えて宣言する（`MoveAction.megaEvolve`）。

## ダメージ計算（乱数・急所）

| 項目 | 状態 | 実装箇所 |
|------|------|---------|
| 乱数（0.85〜1.00の16段階・ヒットごと） | 実装済み（2026-10-18 T0） | `BattleEngine.rollDamageFactor()` / `rollDamage()`（乱数列は注入済みの`rng`経由。seed固定で再現可） |
| 急所（1/24・1.5倍・壁と不利ランクを無視・最低1ダメージ） | 実装済み（2026-10-18 T0） | `BattleEngine.rollCriticalHit()` / `applyModifiers()` / `calculateAttack()` / `calculateDefense()`。テスト: `tests/damage-variance.test.ts` |
| 急所無効（シェルアーマー） | 実装済み | `AbilityDefinition.preventsCriticalHits` |
| 急所ランク（きょううん・するどいツメ・高急所技） | 未実装 | 出典: champions.pokewiki.net「ダメージ計算式」（ランク0=1/24、+1=1/8、+2=1/2、+3=1/1） |
| カブトアーマー | 未実装 | 特性名がレジストリ未登録のため |

## 技の効果（あくび・なまける）

| 技 | 効果 | 実装箇所 |
|------|------|---------|
| あくび | 相手を「ねむけ」にし、次のターンの終了時に「ねむり」にする。交代で解除。必ず命中 | `useMove`（`inflictsDrowsy`）→ `applyDrowsySleep`（`endTurn` から呼ぶ）→ `BattleRunner.switchTo` の `resetDrowsy`。テスト: `tests/status-state.test.ts` |
| なまける | 自分のHPを最大HPの1/2回復。HPが満タンなら効果なし（`no-effect` / `full-hp`） | `useMove`（`selfHealPercent`）。テスト: `tests/status-state.test.ts` |
| こわいかお | 相手のすばやさランクを2段階下げる（下限 -6） | `applyTargetStatChange`（`targetStatChange`）。テスト: `tests/stat-stages.test.ts` |
| てっぺき | 自分のぼうぎょランクを2段階上げる | `applySelfStatChange`（`selfStatChange`）。テスト: `tests/stat-stages.test.ts` |
| ボディプレス | ダメージ計算に「こうげき」ではなく「ぼうぎょ」とその能力ランクを使う。やけどでも半減しない | `calculateAttack`（`usesDefenseForAttack`）。テスト: `tests/stat-stages.test.ts` |
| かげうち | 優先度+1のゴースト物理技（解決順は既存の優先度ソートに載る） | `battle-runner` の優先度ソート。テスト: `tests/priority-and-encore.test.ts` |
| アンコール | 相手が直前に使った技を3ターン固定する（相手がまだ動いていなければそのターンを含む。交代で解除。直前の技が無ければ失敗） | `useMove`（`inflictsEncore`）→ `Pokemon.applyEncore` / `canUseMove` / `startTurn` の期限解除。テスト: `tests/priority-and-encore.test.ts` |
| サイコフィールド | 5ターン（グランドコートで8ターン）フィールドを展開。接地している側のエスパー技を1.3倍、接地している相手への先制技を無効化 | `useMove`（`fieldEffect: 'psychic-terrain'`）+ `isGrounded` + 威力補正 + 先制技の無効化。テスト: `tests/terrain.test.ts` |
| ワイドフォース | サイコフィールド下で接地していれば威力1.5倍（フィールドの1.3倍も重なる） | `calculateAttack` 手前の威力補正（`boostedByPsychicTerrain`）。テスト: `tests/terrain.test.ts` |

### メガシンカ（Champions 独自）

| メガ | ストーン | タイプ / 特性 / 種族値 | テスト |
|------|---------|----------------------|--------|
| メガガブリアスZ | `garchompite-z` | ドラゴン単 / ふゆう / 108-130-85-141-85-151 | `tests/mega-evolution.test.ts` |

**注意**: 本編のメガガブリアス（`garchompite` → `mega-garchomp`・dragon/ground・すなのちから・S-10）とは別物。両方のテストで取り違えを防いでいる。

出典: yakkun.com（ポケモンチャンピオンズ図鑑）の技説明。

## 構築カタログ（`src/data/meta-teams.ts`）

構築データ（上位構築の6体・持ち物・技・能力ポイント）はエンジンに含めない。エンジンは型と変換だけを持つ。

| 関数 | 役割 |
|------|------|
| `loadMetaTeams(path)` | 構築カタログの JSON（`MetaTeamEntry[]`、技は `MoveInput`）を読み、技を `createMove` で作り直す |
| `toPokemon` / `teamToPokemons` | カタログの1体・1構築を `Pokemon` にする（能力ポイントと性格補正を反映） |
| `setDefaultBeliefTeams(teams)` | 不完全情報で使う既定の信念（相手の型の候補）の元になる構築プールを登録する。未登録なら信念は空 |

**PPの複製**: `BattleEngine` は使用時に `move.pp -= 1` で技オブジェクトを書き換える。カタログの `moves` をそのまま渡すと、同じ構築のミラー対戦で左右が同じ技オブジェクトを共有してPPが二重に減り、試合が終わらなくなる。`toPokemon` は `cloneMove` で複製する。

## 特性（追加分）

| 特性 | 効果 | 実装箇所 |
|------|------|---------|
| サイコメイカー | 入場時にサイコフィールドを展開（5ターン。グランドコート持ちなら8ターン） | `rules/abilities/meta-abilities.ts` の `PSYCHIC_SURGE` |
| ばけのかわ | Champions仕様（第8世代以降準拠）。1回だけ技のダメージを無効化して最大HPの1/8を受け、フォルムチェンジする。交代で復活しない（バトル中1回きり）。タイプ無効の技では発動せず、ステロ・変化技・追加効果は防がない | `DISGUISE`（`onDamaged`）+ `Pokemon.disguiseBroken` + `BattleEngine.applyDamage`（実ダメージを返す） |
| おうごんのからだ | 相手からの変化技を無効化（ダメージ技は通る） | `GOOD_AS_GOLD`（`blocksMove`） |
| クリアボディほか13種 | 名前のみ登録（効果は未実装） | `ability-names.ts` |

**gamewith 最強パーティランキング（2026-10-19 取得）の11構築に登場する特性37種をすべて登録済み**（`tests/ability-coverage.test.ts` と `tests/meta-teams.test.ts` で固定）。内訳は「未実装の特性・技の棚卸し」を参照。

2026-10-19 に追加した特性名: `volt-absorb`（ちくでん）・`thermal-exchange`（ねつこうかん）・`flower-veil`（フラワーベール）・`fairy-aura`（フェアリーオーラ）・`tobidasu-nakami`（とびだすなかみ・メガウツボット、英語名未公開のためローマ字キー）。いずれも名前だけの登録。

## 技の効果（現環境の構築で使われるもの）

| 技 | 効果 | 実装 |
|----|------|------|
| みがわり | 最大HPの1/4を払って身代わりを出す。ダメージは身代わりが受ける。残りHPが代償以下なら失敗。交代で消える | `createsSubstitute` / `Pokemon.substituteHP` |
| くろいきり | 場に出ている全員の能力変化をリセットする | `resetsStatStages` |
| ドレイン技（きゅうけつ・ギガドレイン・むねんのつるぎ等） | 与えたダメージの50%を回復する | `drainPercent` |
| まもる | そのターン相手の技を無効化。連続使用は成功率が1回ごとに1/3になる（1→1/3→1/9…、7回目からは下がらない） | `protects` / `Pokemon.protecting` |
| ねむる | HP全回復＋2回の行動の間ねむり（3回目の行動で目を覚ます）。HP満タン・状態異常ありでは失敗 | `rests` / `Pokemon.applySleep` |
| 反動（ウェーブタックル・てっていこうせん等） | 与えたダメージの割合、または最大HPの割合を自分も受ける | `recoilPercent` / `recoilMaxHpPercent` |
| ふいうち | 相手がそのターン攻撃技を選んでいなければ失敗 | `failsUnlessTargetAttacks` / `intendsToAttackThisTurn` |
| イカサマ | ダメージ計算に相手のこうげきを使う | `usesTargetAttack` |
| くさむすび・けたぐり | 威力が相手の体重で決まる（20〜120） | `weightBasedPower` / `Pokemon.weightKg` |
| はたきおとす | 落とせる持ち物を持つ相手には威力1.5倍、命中後に落とす（メガストーンは不可） | `knockOff` / `isMegaStone` |
| ポルターガイスト | 相手が持ち物を持っていなければ失敗 | `failsIfNoItem` |
| ダメおし | そのターン既に相手がダメージを受けていれば威力2倍 | `doublesIfTargetDamaged` |
| トリックフラワー | 必ず急所（シェルアーマー等が優先） | `alwaysCrit` |
| オーロラベール | 5ターンの間、張られた側が受けるダメージを半減 | `fieldEffect: 'aurora-veil'` |
| ねがいごと | 次のターンの終了時に、場に出ているポケモンを、使ったポケモンの最大HPの半分だけ回復 | `wishes` / `BattleField.wish` / `wishHeal` |
| ミストフィールド | 5ターン展開。接地側は状態異常無効＋ドラゴン技半減 | `fieldEffect: 'misty-terrain'` |
| ほえる・ドラゴンテール | 相手を控えと強制交代させる（無作為） | `forcesSwitch` / `BattleRunner.applyForcedOutSwitch` |
| ひるみ | `flinchChance`（%）。先に当てたときだけ、相手はそのターン動けない。みがわり・せいしんりょくで防ぐ | `BattleEngine.flinchedThisTurn` |
| ミラーコート | そのターンに受けた特殊ダメージの2倍を返す。受けていなければ失敗、あくタイプには無効 | `reflectsSpecialDamage` |
| ねばねばネット | 相手の場に設置。出てきた接地ポケモンの素早さ-1 | `fieldEffect: 'sticky-web'` / `BattleField.stickyWeb` |
| いやしのねがい | 自分が倒れ、次にその側の場に出たポケモンのHPと状態異常を回復。控えがいなければ失敗 | `healingWish` / `BattleField.healingWish` |
| ゆきなだれ | そのターン先に攻撃を受けていれば威力2倍 | `doublesIfHitFirst` |
| フリーズドライ | みずタイプに効果抜群 | `superEffectiveOnWater` |
| ちょうはつ | 相手を3ターンの間、変化技を使えなくする（選べない・出しても失敗。相手がまだ動いていなければそのターンを含む）。みがわりを貫通。メンタルハーブで1回解除。以前は攻撃技を封じる逆の判定で、かける技も無かった | `inflictsTaunt` / `Pokemon.canUseMove` |
| おはかまいり | 倒れている味方1体につき威力+50 | `powerPerFaintedAlly` / `BattleEngine.teamOf` |
| グラスフィールド | 5ターン展開（グラスメイカー・こぼれダネ）。接地側のくさ技1.3倍、接地している相手へのじしん・じならし半減、ターン終了時に接地側を1/16回復 | `BattleEngine.applyGrassyTerrainHeal` / `GRASSY_SURGE` |
| グラススライダー | グラスフィールドで使用者が接地していれば優先度+1 | `priorityInGrassyTerrain` / `BattleEngine.movePriority` |
| でんこうそうげき | 攻撃後、自分はでんきタイプでなくなる。でんきでないときは失敗。場に戻るとタイプは復活する | `selfLosesType` / `Pokemon.lostTypes` |
| さいきのいのり | ひんしの味方1体を最大HPの半分で復活させる。対象は選べず、並び順で最初のひんしが対象。ひんしが不在なら失敗 | `revivesFainted` / `Pokemon.revive` |
| さむいギャグ | 手持ちと入れ替わり、5ターン雪にする（つめたいいわで8ターン） | `weather: 'snow'` + `pivot` |
| アシッドボム | 特殊どく40。100%で相手のとくぼう-2 | `targetStatChange` |
| エレクトロビーム（溜め技） | 1ターン目に特攻+1で溜め、2ターン目に攻撃する。雨なら1ターン目に攻撃する。溜めている間は別の技・交代・メガシンカを選べず、撃つターンに動けなければ溜めは失われる。PPは溜めに入ったターンに1回だけ減る | `chargesFirst` / `chargeSkipWeather: 'rain'` / `selfStatChange` / `Pokemon.chargingMoveName` / `getLegalActions` |
| きょけんとつげき（無防備） | 当てた後、次に自分が行動するまで、相手の技が必中になり受けるダメージが2倍になる。交代で解ける | `leavesWideOpen` / `Pokemon.wideOpen` |
| ぼうふう | 雨で必中、晴れで命中50。30%で相手をこんらんさせる | `accuracyInWeather: { rain: 'always', sun: 50 }` / `confusionChance: 30` |
| こんらん | 1〜4回の行動の間、1/3で自分を攻撃する（威力40・タイプなしの物理。急所・特性・持ち物・やけどは乗らない）。状態異常とは別枠。交代・ラムのみで治り、バトンタッチで引き継ぐ。みがわり・ミストフィールド（接地）はかかるのを防ぐ。ばけのかわは自傷も1回防ぐ | `Pokemon.confusionTurnsLeft` / `BattleEngine.hurtsItselfInConfusion` |
| おきみやげ | 相手の攻撃・特攻を2段階下げ、使用者が倒れる。まもる・みがわりに防がれたとき・外れたときは倒れない。クリアボディ等で下がらなくても倒れる。マジックミラーで跳ね返らない | `userFaints: true` + `targetStatChange` |

### シーズンM-9 の構築で要る効果（2027-01-01 追加）

テスト: `tests/m9-team-effects.test.ts`。技の効果はどれも技データの指定で効くので、指定の無いカタログでは動きが変わらない。

| 名前 | 効果 | 指定・実装 | 出典 |
|------|------|------------|------|
| トランジスタ | でんき技の威力1.3倍 | `TRANSISTOR`（以前は名前だけ登録） | [gamewith](https://gamewith.jp/pokemon-champions/591950) |
| はかいこうせん | 当てた次のターンは反動で動けない（交代・メガシンカも不可）。外れたら反動なし | `rechargesAfter` / `Pokemon.rechargingMoveName` | [gamewith](https://gamewith.jp/pokemon-champions/591984)。交代できないこと・外れたときの扱いは本編の仕様 |
| エレキボール | 素早さが相手の4倍以上で150、3倍120、2倍80、1倍60、遅ければ40 | `speedRatioPower` | 同上（威力40〜150）。段階の境目は本編の仕様 |
| アイススピナー | 当てるとフィールドを解除する | `clearsTerrain` | [gamewith](https://gamewith.jp/pokemon-champions/554644) |

### 溜め技・無防備・こんらん・おきみやげ（2026-12-25 追加）

テスト: `tests/used-move-effects.test.ts`。どれも技データの指定で効くので、指定の無いカタログでは動きが変わらない。

**出典（2026-12-25 に確認）**

| 仕様 | チャンピオンズの資料 | 本編の仕様で補ったところ |
|------|--------------------|------------------------|
| エレクトロビーム | [pokemon-zone](https://www.pokemon-zone.com/champions/moves/electro-shot/): 威力130・命中100・PP12。使ったターンに溜め、次のターンに攻撃。使ったターンに特攻+1。雨ならすぐ攻撃 | 動けなかったときに溜めが失われること、PPを払う時点、溜め中に交代できないこと |
| きょけんとつげき | [Serebii](https://serebii.net/attackdex-champions/glaiverush.shtml)・[gamewith](https://gamewith.jp/pokemon-champions/575703): 威力120・命中100・PP8。次に行動するまで無防備。[無防備](https://www.pokemon-zone.com/champions/status/wide-open/): 相手の技が必中・ダメージ2倍 | 当たったときだけ無防備になること（[Bulbapedia](https://bulbapedia.bulbagarden.net/wiki/Glaive_Rush_(move))） |
| ぼうふう | [gamewith](https://gamewith.jp/pokemon-champions/554232): 威力110・命中70・PP12。30%でこんらん、雨で必中、晴れで命中が下がる | 晴れの命中率50（チャンピオンズの資料には数値が無い） |
| こんらん | [gamewith](https://gamewith.jp/pokemon-champions/546478)・[pokemon-zone](https://www.pokemon-zone.com/champions/status/confused/): 1〜4ターン、1/3で自傷、威力40の物理。[ラムのみ](https://gamewith.ai/pokemon-champions/ja/items/152)で治る | ターン数が等確率であること、自傷に乗らない補正、バトンタッチで引き継ぐこと（[Bulbapedia](https://bulbapedia.bulbagarden.net/wiki/Confused)） |
| おきみやげ | [vandal](https://vandal.elespanol.com/en/pokemon-champions/pokemon-champions-all-moves-effects-and-stats.html): 命中100・PP12。攻撃・特攻を2段階下げ、使用者が倒れる | 防がれたとき・下がらないときの扱い（[Bulbapedia](https://bulbapedia.bulbagarden.net/wiki/Memento_(move)) 第5世代以降） |

本編で補ったもののうち出典の無いもの（溜めが失われる条件・PPを払う時点・溜め中の交代、晴れの命中率、みがわり・ミストフィールドでこんらんしないこと）は、本編の一般的な仕様に合わせたもので、参照したページでは確かめられていない。

チャンピオンズの[技の変更一覧](https://serebii.net/pokemonchampions/updatedattacks.shtml)に、この4つの技は載っていない（本編からの変更は見つからなかった）。

**まだ見ていないところ**

- 方策の概算（`damageRatio`。凍結ベースライン v1 と、V の `damage_out` 等の特徴量）は、エレクトロビームをすぐ当たる威力130の技として数える。凍結した基準と学習済みの V の入力を変えないため、そのままにした。見積もり列（`estimateDamage`、est_*）は、溜めが要るターンを0として扱う。
- 溜め・こんらん・無防備は、V の特徴量に無い。1手先読みの中では実際に起きるが、読んだ先の局面の評価には出ない。
- ソーラービームも `chargesFirst` + `chargeSkipWeather: 'sun'` で溜め技になるが、雨・砂・雪で威力が半減する効果は未実装。
- こんらんさせる変化技（あやしいひかり・いばる等）と、マイペース・キーのみは未実装（構築での採用なし）。

**まきびし・どくびしは `fieldEffect`（'spikes' / 'toxic-spikes'）として実装済み**（前の記録で未実装と書いていたのは誤り）。

**残っている主な未実装の技効果**（pokesol M-4 トップ5が使う技80件から抽出）: サイコショック（特殊技なのに相手のぼうぎょで計算）、サイコファング（壁を壊す）、パワフルエッジ（まもるを貫通）、ヘビーボンバー（体重比で威力）、うたかたのアリア（相手のやけどを治す）、クリアスモッグ（相手の能力変化をリセット）、じごくづき（音技を封じる）、トリック（持ち物の交換）。

**天候を延ばすいわ**: あついいわ（にほんばれ）・しめったいわ（あめ）・さらさらいわ（すなあらし）・つめたいいわ（ゆき）を持つと、技・特性で張った天候が5ターンではなく8ターンになる（`BattleEngine.weatherTurnsFor`）。フィールドはグランドコートで同じく8ターン（`terrainTurnsFor`）。

**タイプ強化の持ち物**: くろいメガネ（あく）・りゅうのキバ（ドラゴン）・しんぴのしずく（みず）・のろいのおふだ（ゴースト）は、対応するタイプの技の威力1.2倍（`TYPE_BOOST_ITEMS`）。**ひかりのねんど**: リフレクター・オーロラベールを8ターンにする（ひかりのかべは技そのものが未実装）。

**特性（2026-10-26 追加）**: きれあじ（切る技1.5倍。切る技は名前の一覧で判定。チャンピオンズで加わったシャドークロー・ドラゴンクロー・ブレイククローを含む）、すいほう（みず技2倍・受けるほのお技半減・やけど無効）。

**メガシンカ（2026-10-26 追加、出典は Bulbapedia）**: メガユキメノコ（`froslassite`・こおり/ゴースト・ゆきふらし）、メガアブソルZ（`absolite-z`・あく/ゴースト・きれあじ）、メガムクホーク（`staraptite`・かくとう/ひこう・あまのじゃく）。

**メガシンカ（2026-10-31 追加、41種）**: pokedb の上位構築データ（M-1〜M-6、シングル・ダブル）に出るメガストーンのうち、エンジンに無かったものをすべて足した。
種族値・タイプ・特性は PokeAPI の `pokemon/{種族}-mega` から算出した（既存の35種で PokeAPI と全種一致を確認）。テストは `tests/new-megas.test.ts`。

- Z-A/Champions のメガ: スターミー・メガニウム・キラフロル・エアームド・ブリガロン・カエンジシ（対象は `pyroar-male`）・セグレイブ・ドラミドロ・ケケンカニ・チリーン・ゴルーグ・ドリュウズ・シャンデラ・ズルズキン・エンブオー・ガメノデス・ルチャブル・カラマネロ・オーダイル・ジジーロン
- 本編のメガ: ヤドラン・プテラ・カイロス・バンギラス・ヘラクロス・エルレイド・バクーダ・ボスゴドラ・ピジョット・チルタリス・ライボルト・サメハダー・チャーレム・フーディン・ヘルガー・ユキノオー・スピアー・デンリュウ・アブソル（`absolite`。アブソルZとは別）・タブンネ・ハガネール

あわせて実装した特性: メガソーラー（自分の技は晴れの下として扱う）、Fire Mane（ほのお技1.5倍。日本語名は未確認）、スキルリンク、ちからずく（追加効果といのちのたまの反動を打ち消す）、てつのこぶし、ふかしのこぶし、かんつうドリル（まもるを貫通して1/4）、フィルター、がんじょうあご、ヨガパワー、すりぬけ（壁とみがわりを無視。音技の貫通は未対応）、サンパワー、ぎゃくじょう、ドラゴンスキン。
ちからもちは、とくこうまで2倍にしていたのを、こうげきだけに直した。

効果が無い・未実装のまま残した特性: すじがねいり（メガエアームド。わざを引き寄せる効果の無視で、シングルでは効果が無い）、いやしのこころ（メガタブンネ。味方の回復で、シングルでは効果が無い）、トレース（メガフーディン。写した特性を交代で戻す仕組みが要る）。

**ゴツゴツメット（`rocky-helmet`）**: 接触技を受けたとき、攻撃者に攻撃者の最大HPの1/6。接触は技の `contact` で判定する（カタログ側で付ける。PokeAPI に接触の情報が無いため）。同じ理由で、さめはだ・かたいツメ・はどうのぼうごも `contact` を付けたカタログでだけ効く。さめはだの反撃は、以前は自分の最大HPの1/8で計算していたのを、攻撃者の最大HPの1/8に直した。

**天候「ゆき」**: チャンピオンズの天候は SV 以降と同じゆき（`'snow'`）。毎ターンのダメージは無く、こおりタイプのぼうぎょ1.5倍、ふぶき必中、オーロラベールはゆきの間だけ張れる。すなあらしは いわタイプのとくぼう1.5倍。

**ふうせん（`air-balloon`）**: 割れるまでじめん技が当たらず（失敗理由 `blocked-by-item`）、接地していない扱い（フィールドの効果・まきびし・どくびしを受けない）。ダメージ技を受けると割れる（みがわりが受けたときは割れない）。方策の見積もり（`damageRatio`）は、相手の持ち物が見えない場合があるため、ふうせんを考えていない。

## チャンピオンズの数値（2026-12-25 に照合）

本編と違う、または実装がずれていた数値を直した。テスト: `tests/champions-values.test.ts`。

| 仕様 | 直す前 | 直した後 | 出典 |
|------|--------|---------|------|
| 特性の天候＋対応するいわ | 5ターン | 8ターン | [Serebii 持ち物](https://serebii.net/pokemonchampions/items.shtml)（雨・晴れ・砂・雪とも「3 extra」） |
| エレキメイカー・こぼれダネ＋グランドコート | 5ターン | 8ターン | 同上 |
| 先頭の特性で張った天候・フィールド | 4ターン（延長で7） | 5ターン（延長で8） | 1ターン目の開始時に1減っていた。残りターンは終了時に減らす |
| まひで動けない確率 | 25% | 12.5% | [Serebii 状態異常](https://serebii.net/pokemonchampions/statusconditions.shtml)・[pokemon-zone](https://www.pokemon-zone.com/champions/status/)・[gamewith](https://gamewith.jp/pokemon-champions/546478) |
| ねむりで動けない回数 | 1〜3回（等確率） | 1回（1/3）か2回（2/3）。ねむるは2回 | 同上 |
| ねむりの数え方 | ターン終了ごと | 動こうとした回数 | 同上（「2回目の行動で 1/3、3回目で必ず」）。交代したターンを数えないのは本編仕様 |
| こおりが解ける確率 | 20%、上限なし | 25%、3回目には必ず | 同上 |
| こおりが解ける技 | なし | ほのお技・ねっとうを受ける、フレアドライブ・ねっとうを使う | 同上、[Serebii 技一覧](https://serebii.net/pokemonchampions/moves.shtml)・[vandal](https://vandal.elespanol.com/en/pokemon-champions/pokemon-champions-all-moves-effects-and-stats.html) |
| タイプによる状態異常の無効 | 変化技だけ。こおりとこおりタイプ、どくとどくタイプは抜け | 追加効果でも無効。抜けも足した | pokemon-zone・gamewith（同上） |
| まもるの連続成功率 | 1/2 ずつ | 1/3 ずつ（7回目からは下がらない） | [Serebii まもる](https://serebii.net/attackdex-champions/protect.shtml)・[gamewith](https://gamewith.jp/pokemon-champions/554457) |
| アンコール・ちょうはつ | 相手より先に当てるとアンコールは4回、後に当てるとちょうはつは2回 | どちらも3回 | [op.gg](https://op.gg/pokemon-champions/buff-effects/encore)（説明文「3ターン」）。動いた後に当てたときの数え方は本編仕様 |
| ねがいごとの回復量 | 回復する側の最大HPの半分 | 使った側の最大HPの半分 | [gamerch](https://gamerch.com/pokemonchampions/980393) |
| きれあじが乗る技 | シャドークロー等は対象外 | シャドークロー・ドラゴンクロー・ブレイククローも1.5倍 | [Serebii 技の変更](https://serebii.net/pokemonchampions/updatedattacks.shtml) |

- こおりの「3ターン目」は、動こうとした回数で数えた。交代をはさんだときの数え方は資料に無い。
- すなあらしのダメージは最後のターンの終了時には無い（本編仕様。チャンピオンズの資料では確かめられていない）。5ターンの砂で4回になる。
- 2026-12-02 のバランス調整（[公式](https://news.pokemon-home.com/ja/page/882.html)）で変わったのは、いやなおと・いわなだれ・はがねのつばさ・きんぞくおん・こおりのいぶきの5技と、もらいび・すじがねいり。技の数値はカタログの側が持つ。もらいびがメガシンカ後も続く変更と、すじがねいりは未対応。
- 学習済みの V の特徴量 `sleep_left_*` は、残りのターン数ではなく、あと何回の行動を失うかになった。眠った直後の意味は変わらない。

## 未実装

| 道具 | ID | 効果 | 備考 |
|------|-----|------|------|
| とつげきチョッキ | `assault-vest` | 特防1.5倍 / 変化技を選べない | 合法手判定への追加が必要 |
| じゃくてんほけん | `weakness-policy` | 効果抜群を受けたとき攻撃・特攻+2 | |
| その他の半減実・こだわりトリック等 | | | |

---

#pokemon-champions #バトルエンジン #アイテム
