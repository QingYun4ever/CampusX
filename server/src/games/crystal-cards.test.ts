import assert from 'node:assert/strict';
import test from 'node:test';
import { Card, Color, Game, Value } from 'uno-engine';
import { CrystalCards } from './crystal-cards.ts';

// Set up known cards instead of relying on the engine's random deal and shuffle.
function match(hands: Card[][], pile: Card[], discard: Card[] = [], top = new Card(Value.FIVE, Color.RED)) {
  const cards = new CrystalCards(hands.length);
  const state = cards as unknown as { game: Game; pile: Card[]; discard: Card[] };
  state.game.currentPlayer = state.game.getPlayer('0');
  state.game.discardedCard = top;
  hands.forEach((hand, seat) => { state.game.getPlayer(String(seat)).hand = hand; });
  state.pile = pile;
  state.discard = discard;
  return cards;
}

const red = (value: Value) => new Card(value, Color.RED);
const blue = (value: Value) => new Card(value, Color.BLUE);

test('a declaration at two cards survives playing down to one', () => {
  const cards = match([[red(Value.ONE), red(Value.TWO)], [blue(Value.ONE)]], [red(Value.THREE)]);
  cards.yell(0);
  assert.equal(cards.hasYelled(0), true);
  cards.play(0, 0);
  assert.equal(cards.handSize(0), 1);
  assert.equal(cards.hasYelled(0), true);
  assert.deepEqual(cards.catchable(), [1]);
});

test('drawing an unplayable card advances the turn without getting stuck', () => {
  const cards = match([[red(Value.ONE)], [red(Value.TWO)]], [blue(Value.THREE)]);
  assert.deepEqual(cards.draw(0), { card: { gem: 'violet', face: '3' }, playable: false });
  assert.equal(cards.turn, 1);
  assert.equal(cards.hasDrawn, false);
  assert.equal(cards.handSize(0), 2);
});

test('a playable draw remains the only playable card until played or passed', () => {
  const cards = match([[red(Value.ONE)], [blue(Value.TWO)]], [red(Value.THREE)]);
  assert.equal(cards.draw(0)?.playable, true);
  assert.equal(cards.turn, 0);
  assert.deepEqual(cards.playable(0), [false, true]);
  cards.pass(0);
  assert.equal(cards.turn, 1);
  assert.equal(cards.hasDrawn, false);
});

test('an exhausted draw passes without cancelling a declaration', () => {
  const cards = match([[red(Value.ONE)], [blue(Value.TWO)]], []);
  cards.yell(0);
  assert.equal(cards.draw(0), null);
  assert.equal(cards.turn, 1);
  assert.equal(cards.hasYelled(0), true);
});

test('a penalty recycles the previous top card and clears the victim declaration', () => {
  const cards = match([[red(Value.DRAW_TWO), red(Value.ONE)], [blue(Value.ONE), blue(Value.TWO)]], []);
  cards.yell(1);
  cards.play(0, 0);
  assert.equal(cards.handSize(1), 3);
  assert.equal(cards.hasYelled(1), false);
  assert.deepEqual(cards.top, { gem: 'rose', face: 'draw2' });
  assert.equal(cards.turn, 0);
});

test('catching reports the cards actually available and never repeatedly catches an empty pile', () => {
  const cards = match([[red(Value.ONE)], [blue(Value.TWO)]], [red(Value.THREE)]);
  assert.equal(cards.catch(1), 1);
  assert.equal(cards.handSize(1), 2);
  assert.deepEqual(cards.catchable(), []);
  assert.equal(cards.catch(0), 0);
  assert.equal(cards.handSize(0), 1);
});

test('a recycled wild loses its old color before it is drawn', () => {
  const wild = new Card(Value.WILD, Color.BLUE);
  const cards = match([[red(Value.ONE)], [blue(Value.TWO)]], [], [wild]);
  assert.deepEqual(cards.draw(0), { card: { gem: null, face: 'wild' }, playable: true });
  assert.equal(cards.turn, 0);
  assert.deepEqual(cards.playable(0), [false, true]);
});

test('drawing clears an earlier declaration when the hand actually changes', () => {
  const cards = match([[red(Value.ONE)], [blue(Value.TWO)]], [red(Value.THREE)]);
  cards.yell(0);
  cards.draw(0);
  assert.equal(cards.handSize(0), 2);
  assert.equal(cards.hasYelled(0), false);
});
