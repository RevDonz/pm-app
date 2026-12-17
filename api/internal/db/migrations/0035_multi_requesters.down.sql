-- Tasks keep their first requester (the mirror columns of work_items); the
-- other requesters and who confirmed in a round are lost.
DROP TABLE confirmation_acks;
DROP TABLE item_requesters;
