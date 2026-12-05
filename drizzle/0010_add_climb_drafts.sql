ALTER TABLE `climbs` ADD `draft_profile_id` text REFERENCES profiles(id) ON DELETE CASCADE;
