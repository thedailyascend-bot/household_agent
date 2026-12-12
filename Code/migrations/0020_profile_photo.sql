-- The member's own profile photo, shown to customers on the "X is available" card. Sent by the member for
-- this purpose (PHOTO); never the ID photo or selfie. A file name in the files folder; null = none.
alter table members add column profile_photo text;
