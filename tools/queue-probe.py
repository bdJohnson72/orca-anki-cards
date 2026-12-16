# Probe: what order does Anki's own scheduler give? Builds a scratch collection (a temp folder, never yours),
# adds new, review, learning (now / ahead / day) cards and prints get_queued_cards() with default limits and a limit of 2.
# Run with Anki's own Python:  "$HOME/Library/Application Support/AnkiProgramFiles/.venv/bin/python" -I tools/queue-probe.py
# Result on Anki 25.09.5 (the numbers src/due.ts is built on): learning due now first; new and review mixed evenly
# (n r n r n r n r n for 5 new and 4 review-like cards); learn-ahead last; limits cap new and review counts;
# new cards are also capped by what is left of the review limit (so a deck can show fewer new cards than its new limit).
import os, tempfile, time
from anki.collection import Collection
d = tempfile.mkdtemp(dir=os.getcwd())
col = Collection(os.path.join(d, 'c.anki2'))
did = col.decks.id('T')
m = col.models.by_name('Basic')
def add(front):
    n = col.new_note(m); n['Front']=front; n['Back']='b'; col.add_note(n, did); return n.cards()[0]
cards = {}
for i in range(5): cards[f'new{i}'] = add(f'new{i}')
for i in range(3): cards[f'rev{i}'] = add(f'rev{i}')
for i in range(2): cards[f'lrnNow{i}'] = add(f'lrnNow{i}')
cards['lrnAhead'] = add('lrnAhead')
cards['lrnDay'] = add('lrnDay')
# make review cards: set via direct fields
today = col.sched.today
for i in range(3):
    c = col.get_card(cards[f'rev{i}'].id); c.type=2; c.queue=2; c.due=today-(3-i)*2; c.ivl=10; c.factor=2500; c.reps=3; col.update_card(c)
now = int(time.time())
for i,off in enumerate([-120,-60]):
    c = col.get_card(cards[f'lrnNow{i}'].id); c.type=1; c.queue=1; c.due=now+off; c.left=1001; c.reps=1; col.update_card(c)
c = col.get_card(cards['lrnAhead'].id); c.type=1; c.queue=1; c.due=now+600; c.left=1001; c.reps=1; col.update_card(c)
c = col.get_card(cards['lrnDay'].id); c.type=3; c.queue=3; c.due=today; c.left=1001; c.reps=3; c.ivl=5; col.update_card(c)
col.decks.select(did)
byid = {v.id:k for k,v in cards.items()}
def show(label):
    q = col.sched.get_queued_cards(fetch_limit=100)
    print(label, 'counts new/learn/rev=', q.new_count, q.learning_count, q.review_count)
    print('  order:', [(byid[x.card.id], x.queue) for x in q.cards])
show('default')
conf = col.decks.config_dict_for_deck_id(did)
print('conf new/day', conf['new']['perDay'], 'rev/day', conf['rev']['perDay'], 'newMix', conf.get('newMix'), 'newSpread', conf.get('newSpread'), 'revOrder', conf.get('revOrder'), 'lrnAhead', col.get_config('collapseTime'))
# limit new to 2, review to 2
conf['new']['perDay']=2; conf['rev']['perDay']=2; col.decks.update_config(conf)
show('limits new2 rev2')
tree = col.sched.deck_due_tree()
def walk(n):
    if n.name=='T': print('  tree', n.new_count, n.learn_count, n.review_count)
    for ch in n.children: walk(ch)
walk(tree)
# newSpread options
for spread,name in [(0,'DISTRIBUTE'),(1,'LAST'),(2,'FIRST')]:
    conf['new']['perDay']=20; conf['rev']['perDay']=200; col.decks.update_config(conf)
    col.set_config('newSpread', spread)
    show(f'newSpread {name}')
col.close()
