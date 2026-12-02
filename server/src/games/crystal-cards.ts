/**
 * 「晶牌」：同色或同点就能出、先出完手牌的人赢（Crazy Eights 一类的玩法）。
 *
 * 规则引擎用开源的 uno-engine（MIT，github.com/danguilherme/uno）：发牌、能不能接、
 * 跳过 / 反转 / +2 / 变色 / 变色 +4 的效果都交给它。外面这层补上它没管的：
 * - 一回合只能摸一张，摸到能接的牌可以出或跳过，接不上则自动跳过
 * - 摸牌堆空了把弃牌堆洗回去（引擎会凭空再造一副新牌，手里的牌就重复了）
 * - 有人出完就结束，之后的操作都拒绝
 * - 报单 / 抓报单：剩一张没报单被别人抓到，罚摸两张
 * - 机器人出牌
 *
 * 只是借用规则引擎；游戏名、牌面、配色都是我们自己的，不用原游戏的名字和样子。
 */
import { randomInt } from 'node:crypto';
import { Card, Color, Game, Value } from 'uno-engine';

export const GEMS = ['rose', 'violet', 'teal', 'amber'] as const;
export type Gem = (typeof GEMS)[number];
export type Face = '0' | '1' | '2' | '3' | '4' | '5' | '6' | '7' | '8' | '9' | 'draw2' | 'reverse' | 'skip' | 'wild' | 'wild4';

const gemOf: Record<number, Gem> = { [Color.RED]: 'rose', [Color.BLUE]: 'violet', [Color.GREEN]: 'teal', [Color.YELLOW]: 'amber' };
const colorOf: Record<Gem, Color> = { rose: Color.RED, violet: Color.BLUE, teal: Color.GREEN, amber: Color.YELLOW };
const faceOf = (v: Value): Face =>
  v <= Value.NINE ? (String(v) as Face) : v === Value.DRAW_TWO ? 'draw2' : v === Value.REVERSE ? 'reverse' : v === Value.SKIP ? 'skip' : v === Value.WILD ? 'wild' : 'wild4';

export const GEM_NAMES: Record<Gem, string> = { rose: '蔷薇', violet: '紫晶', teal: '青玉', amber: '琥珀' };
const FACE_NAMES: Record<Face, string> = {
  0: '0', 1: '1', 2: '2', 3: '3', 4: '4', 5: '5', 6: '6', 7: '7', 8: '8', 9: '9',
  draw2: '+2', reverse: '反转', skip: '跳过', wild: '变色', wild4: '变色 +4',
};

export interface CardView {
  gem: Gem | null;
  face: Face;
}
const view = (c: Card): CardView => ({ gem: c.isWildCard() && c.color === undefined ? null : gemOf[c.color], face: faceOf(c.value) });
export const cardName = (c: CardView) => (c.face === 'wild' || c.face === 'wild4' ? FACE_NAMES[c.face] : `${GEM_NAMES[c.gem!]} ${FACE_NAMES[c.face]}`);

function shuffled<T>(list: T[]) {
  for (let i = list.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [list[i], list[j]] = [list[j], list[i]];
  }
  return list;
}

export type MoveError = string;

/** 一局牌。座位用下标 0..n-1；引擎里的玩家名就是座位号字符串 */
export class CrystalCards {
  readonly seats: number;
  private game: Game;
  private pile: Card[];
  private discard: Card[] = [];
  /** 当前玩家这回合摸到的那张（摸过之后只能出这张或跳过） */
  private drawnCard: Card | null = null;
  private yelled = new Set<number>();
  winner: number | null = null;

  constructor(seats: number) {
    this.seats = seats;
    this.game = new Game(Array.from({ length: seats }, (_, i) => String(i)));
    // 换掉引擎的摸牌堆：剩下的牌重新洗一遍，摸空了把弃牌洗回来
    const internal = this.game as unknown as { drawPile: { cards: Card[] } };
    this.pile = shuffled([...internal.drawPile.cards]);
    const self = this;
    (this.game as unknown as { drawPile: unknown }).drawPile = {
      get length() {
        return self.pile.length;
      },
      get cards() {
        return self.pile;
      },
      draw(n = 1) {
        const out: Card[] = [];
        for (let i = 0; i < n; i++) {
          if (!self.pile.length) self.recycle();
          const c = self.pile.pop();
          if (!c) break;
          out.push(c);
        }
        return out;
      },
    };
  }

  private recycle() {
    for (const c of this.discard) if (c.isWildCard()) c.color = undefined as unknown as Color;
    this.pile = shuffled(this.discard);
    this.discard = [];
  }

  private player(seat: number) {
    return this.game.getPlayer(String(seat));
  }
  get turn() {
    return Number(this.game.currentPlayer.name);
  }
  get top(): CardView {
    return view(this.game.discardedCard);
  }
  get clockwise() {
    return this.game.playingDirection === 1;
  }
  get hasDrawn() {
    return this.drawnCard !== null;
  }
  get pileCount() {
    return this.pile.length;
  }
  /** 弃牌堆里压着几张（不算最上面那张） */
  get discardCount() {
    return this.discard.length;
  }
  hand(seat: number) {
    return this.player(seat).hand.map(view);
  }
  handSize(seat: number) {
    return this.player(seat).hand.length;
  }
  hasYelled(seat: number) {
    return this.yelled.has(seat);
  }
  /** 手里每张牌现在能不能出（不是自己回合全是 false） */
  playable(seat: number) {
    const hand = this.player(seat).hand;
    if (this.winner !== null || seat !== this.turn) return hand.map(() => false);
    const top = this.game.discardedCard;
    return hand.map((c) => (this.drawnCard ? c === this.drawnCard : true) && (c.isWildCard() || c.color === top.color || c.value === top.value));
  }
  /** 剩一张、没报单、能被抓的座位 */
  catchable() {
    if (this.winner !== null || (!this.pile.length && !this.discard.length)) return [];
    return Array.from({ length: this.seats }, (_, i) => i).filter((i) => this.handSize(i) === 1 && !this.yelled.has(i));
  }

  private assertTurn(seat: number) {
    if (this.winner !== null) throw new Error('这局已经结束了');
    if (seat !== this.turn) throw new Error('还没轮到你');
  }

  /** 出第 index 张；变色牌要带上选的颜色。返回出掉的牌 */
  play(seat: number, index: number, gem?: Gem): CardView {
    this.assertTurn(seat);
    const p = this.player(seat);
    const card = p.hand[index];
    if (!card) throw new Error('没有这张牌');
    if (!this.playable(seat)[index]) throw new Error(this.drawnCard ? '摸牌后只能出刚摸到的那张，或者跳过' : '这张接不上');
    if (card.isWildCard()) {
      if (!gem || !GEMS.includes(gem)) throw new Error('请选一个颜色');
      card.color = colorOf[gem];
    }
    const prev = this.game.discardedCard;
    const victim = card.value === Value.DRAW_TWO || card.value === Value.WILD_DRAW_FOUR
      ? this.game.nextPlayer
      : null;
    const victimSize = victim?.hand.length;
    // 两张一样的牌（同色同点）引擎按值找，先把要出的这张挪到最前面，免得出错张
    p.hand.splice(index, 1);
    p.hand.unshift(card);
    // 功能牌的罚摸发生在 play 内，旧顶牌此时已可回收。
    this.discard.push(prev);
    this.game.play(card, { silent: true });
    if (victim && victim.hand.length !== victimSize) this.yelled.delete(Number(victim.name));
    this.drawnCard = null;
    if (p.hand.length === 0) this.winner = seat;
    if (p.hand.length !== 1) this.yelled.delete(seat);
    return view(card);
  }

  /** 摸一张；返回摸到的牌和它能不能出，接不上时自动过牌 */
  draw(seat: number) {
    this.assertTurn(seat);
    if (this.drawnCard) throw new Error('这回合已经摸过了');
    const p = this.player(seat);
    const before = p.hand.length;
    this.game.draw(p, 1, { silent: true });
    const card = p.hand[p.hand.length - 1];
    if (p.hand.length !== before) this.yelled.delete(seat);
    if (p.hand.length === before) {
      // 牌全在别人手里，摸不到：直接算过
      this.pass(seat, true);
      return null;
    }
    this.drawnCard = card;
    const top = this.game.discardedCard;
    const playable = card.isWildCard() || card.color === top.color || card.value === top.value;
    if (!playable) this.pass(seat);
    return { card: view(card), playable };
  }

  /** 摸过牌后不出，轮到下一个 */
  pass(seat: number, force = false) {
    this.assertTurn(seat);
    if (!this.drawnCard && !force) throw new Error('要先摸一张牌才能跳过');
    const g = this.game as unknown as { drawn: boolean };
    g.drawn = true;
    this.game.pass();
    this.drawnCard = null;
  }

  /** 报单：手里不超过两张时都可以先报 */
  yell(seat: number) {
    if (this.winner !== null) throw new Error('这局已经结束了');
    if (this.handSize(seat) > 2) throw new Error('剩两张以内才能报单');
    this.yelled.add(seat);
  }

  /** 抓报单：对方剩一张又没报单，最多罚摸两张。返回实际摸到的张数 */
  catch(target: number) {
    if (this.winner !== null || this.handSize(target) !== 1 || this.yelled.has(target)) return 0;
    const p = this.player(target);
    const before = p.hand.length;
    // The dependency exposes this operation only as a private method.
    const engine = this.game as unknown as { privateDraw: (p: unknown, n: number) => void };
    engine.privateDraw(p, 2);
    return p.hand.length - before;
  }

  /** 机器人：先出能接的功能牌和大点数，留着变色牌；接不上就摸，摸到能出就出。返回要做的动作 */
  botChoice(seat: number): { type: 'play'; index: number; gem?: Gem } | { type: 'draw' } | { type: 'pass' } {
    const hand = this.player(seat).hand;
    const ok = this.playable(seat);
    const count = new Map<Gem, number>();
    for (const c of hand) if (!c.isWildCard()) count.set(gemOf[c.color], (count.get(gemOf[c.color]) ?? 0) + 1);
    const best = ([...count.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? GEMS[randomInt(4)]) as Gem;
    const score = (c: Card) => (c.value === Value.WILD_DRAW_FOUR ? -2 : c.value === Value.WILD ? -1 : c.value >= Value.DRAW_TWO ? 20 : c.value);
    const options = hand.map((c, i) => ({ c, i })).filter(({ i }) => ok[i]).sort((a, b) => score(b.c) - score(a.c));
    if (options.length) {
      const { c, i } = options[0];
      return c.isWildCard() ? { type: 'play', index: i, gem: best } : { type: 'play', index: i };
    }
    return this.drawnCard ? { type: 'pass' } : { type: 'draw' };
  }

  /** 结算用：每个座位手里剩的牌 */
  remaining() {
    return Array.from({ length: this.seats }, (_, i) => this.handSize(i));
  }
}
