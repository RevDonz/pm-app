DROP TABLE IF EXISTS email_outbox, notifications, project_events, activities, comments,
    confirmations, requester_links, work_item_followers, work_item_labels, work_item_assignees,
    work_items, labels, statuses, project_members, projects, password_resets, invites,
    sessions, users;
DROP EXTENSION IF EXISTS citext;
