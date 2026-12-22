import assert from 'node:assert/strict';
import test from 'node:test';
import { cleanSermon, cleanText, correctCatalog, correctPassage, passages, romanToNumber, segmentsHash, segmentsOf } from '../text-clean.mjs';

test('repairs import and scanning damage without touching sound text', () => {
  const cases = [
    ['The love of God\u0097how great!', 'The love of God—how great!'],
    ['his disciples be1ieved, and 0h, how love1y', 'his disciples believed, and Oh, how lovely'],
    ['it cost £50 0s. in 1861', 'it cost £50 0s. in 1861'],
    ['their wor- ship was never- ending', 'their worship was never-ending'],
    ['a two- and three-fold cord', 'a two- and three-fold cord'],
    ['Will you come?Do not delay.', 'Will you come? Do not delay.'],
    ['a servant of God ; and yet . . . wait', 'a servant of God; and yet . . . wait'],
    ['"I am," he said, "the \'Way.\'"', '“I am,” he said, “the ‘Way.’”'],
    ["'Tis the Lord's doing", '’Tis the Lord’s doing'],
    ['See John xiii. 10, and Psalm lxxxix. 30, 34.', 'See John 13:10, and Psalm 89:30, 34.'],
    ['EXPOSITION BY C. H. SPURGEON: PSALM145.', 'EXPOSITION BY C. H. SPURGEON: PSALM 145.'],
    ['ripe for Heaven, Volume 53 www.spurgeongems.org 7', 'ripe for Heaven,'],
    ['II. We come, secondly, to King Charles I. and to you.', 'II. We come, secondly, to King Charles I. and to you.'],
  ];
  for (const [before, after] of cases) assert.equal(cleanText(before), after);
  for (const [before] of cases) assert.equal(cleanText(cleanText(before)), cleanText(before), 'cleaning twice changes nothing');
});

test('keeps paragraph ids, drops page furniture and labels the parts of a sermon', () => {
  const sermon = {
    id: 'example', title: "The Sinner'S Advocate", scripture: '1 John 2:1', blocks: [
      { id: 'p0', type: 'paragraph', text: '(No. 515)' },
      { id: 'p1', type: 'paragraph', text: '"My little children, these things write I unto you."—1 John 2:1.' },
      { id: 'p2', type: 'paragraph', text: `${'The apostle John presents us with a very clear testimony. '.repeat(5)}` },
      { id: 'p3', type: 'paragraph', text: "4 The Sinner's Advocate Sermon #515" },
      { id: 'p4', type: 'paragraph', text: 'IV. Lastly, the comfort of it.' },
      { id: 'p5', type: 'paragraph', text: '—Adapted from The C. H. Spurgeon Collection, Version 1.0, Ages Software, 1.800.297.4307' },
    ],
  };
  const before = JSON.stringify(sermon);
  const edition = cleanSermon(sermon);
  assert.equal(JSON.stringify(sermon), before, 'the imported transcript is not modified');
  assert.equal(edition.title, 'The Sinner’s Advocate');
  assert.deepEqual(edition.blocks.map(({ id, role }) => [id, role]), [['p0', 'front'], ['p1', 'text'], ['p2', 'body'], ['p4', 'section']]);
  assert.equal(edition.blocks.at(-1).number, 4);
  const segments = segmentsOf(edition);
  assert.deepEqual(segments.map(segment => segment.id), ['title', 'scripture', 'p0', 'p1', 'p2', 'p4']);
  assert.notEqual(segmentsHash(segments), segmentsHash(segments.with(0, { ...segments[0], text: 'Changed' })));
});

test('reads Roman numerals strictly', () => {
  assert.deepEqual(['iv', 'lxxxix', 'MDCCCXCII', 'iiii', 'vx', ''].map(romanToNumber), [4, 89, 1892, null, null, null]);
});

test('turns small-capital openings into ordinary words but keeps names and the divine name', () => {
  const open = (text, ...rest) => cleanSermon({ id: 'example', title: 'Example', blocks: [text, ...rest].map((text, i) => ({ id: `p${i}`, type: 'paragraph', text })) }).blocks[0].text;
  assert.equal(open('AS the fleece of Gideon was full of dew'), 'As the fleece of Gideon was full of dew');
  assert.equal(open('I HAVE been thinking of it'), 'I have been thinking of it');
  assert.equal(open('MARTIN LUTHER, the great defender of the faith'), 'Martin Luther, the great defender of the faith');
  assert.equal(open('OUR LORD JESUS CHRIST has said it'), 'Our Lord Jesus Christ has said it');
  assert.equal(open('THE BELIEVER is safe', 'It is well that every Believer knows this.'), 'The Believer is safe');
  for (const text of ['LORD your God, as He has said', 'I AM that I am', 'II. the second point', 'THE GREAT SUPPER']) assert.equal(open(text), text);
});

test('separates words the scan ran together and leaves real compounds alone', () => {
  assert.equal(cleanText('He came andput it ofscripture; OLORD, help'), 'He came and put it of scripture; O LORD, help');
  for (const word of ['sawdust', 'themselves', 'often', 'Andrew', 'willing', 'within', 'Justin', 'godfather', 'notice', 'areas']) assert.equal(cleanText(word), word);
});

test('corrects passages the catalog or the printed page got wrong, and leaves the rest alone', () => {
  const block = text => ({ id: 'p1', type: 'paragraph', text });
  const baptism = { id: 'christian-baptism', title: 'Christian Baptism', scripture: 'Joel 2:12', blocks: [block('"Buried with Him in Baptism." Colossians 2:12.')] };
  assert.equal(cleanSermon(baptism).scripture, 'Colossians 2:12');
  assert.equal(baptism.scripture, 'Joel 2:12', 'the imported sermon is not modified');
  const rock = { id: 'god-alone-the-salvation-of-his-people', title: 'God Alone', scripture: 'Psalms 92:2', blocks: [block('"He only is my rock and my salvation."—Psalm xcii. 2.')] };
  assert.equal(cleanSermon(rock).scripture, 'Psalms 62:2');
  assert.match(cleanSermon(rock).blocks[0].text, /Psalm 62:2\.$/);
  assert.match(cleanSermon(rock, { corrected: false }).blocks[0].text, /Psalm 92:2\.$/);
  assert.equal(correctPassage({ id: 'christian-baptism', scripture: 'Colossians 2:12' }).scripture, 'Colossians 2:12', 'a corrected import is kept');
  assert.deepEqual(correctCatalog({ items: [{ id: 'other', scripture: 'Joel 2:12' }] }).items, [{ id: 'other', scripture: 'Joel 2:12' }]);
  for (const [id, fix] of passages) {
    assert.match(fix.to, /^(?:[123] )?[A-Z][A-Za-z ]+ \d+:\d+(?:–\d+)?$/, id);
    assert.ok(fix.from !== fix.to || fix.printed, `${id} changes something`);
  }
});
