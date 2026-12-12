-- Jobs: people looking for work list the job roles they want (ID-checked like every member), and companies
-- that hire register with at least 2 company certificates (COI, PAN, TAN, MSME/Udyam, GSTIN), checked by
-- a person. Only an approved company is sent candidates: their name and a private profile link. A
-- candidate's phone number is shared only if they agree, for that company.

alter table members drop constraint if exists members_role_check;
alter table members add constraint members_role_check
  check (role in ('worker', 'shop', 'broker', 'owner', 'job_seeker', 'employer'));
alter table members add column experience_years int;          -- job seeker: years of work experience
alter table members add column about text;                    -- job seeker: one line about their skills / education
alter table members add column open_to_work boolean not null default true; -- job seeker: false = not looking now

-- Company certificates live in the same private folder as ID photos; they are kept while the company is a member.
alter table member_files drop constraint if exists member_files_kind_check;
alter table member_files add constraint member_files_kind_check check (kind in ('id_photo', 'selfie', 'signboard', 'company_doc'));
alter table member_files add column doc_type text check (doc_type in ('coi', 'pan', 'tan', 'msme', 'gstin'));
alter table member_files add column doc_checked_by text;     -- reviewer who checked the certificates on approval

create table job_roles (
  id serial primary key,
  slug text not null unique,
  name_en text not null,
  name_ta text not null,
  words text not null default '',                            -- other words people use for it (matching what they type)
  sort int not null default 0
);
insert into job_roles (slug, name_en, name_ta, words, sort) values
  ('driver',        'Driver',                     'ஓட்டுநர்',                 'driving car driver van driver lorry driver truck heavy vehicle cab',  1),
  ('delivery',      'Delivery rider',             'டெலிவரி',                  'delivery boy courier bike rider swiggy zomato',                    2),
  ('helper',        'Helper / Loader',            'உதவியாளர் / லோடர்',         'loader loading unloading packing packer labour labor',            3),
  ('security',      'Security guard',             'செக்யூரிட்டி',              'watchman security guard gate',                                   4),
  ('housekeeping',  'Housekeeping / Cleaner',     'ஹவுஸ்கீப்பிங்',            'cleaner cleaning sweeper office boy maid',                       5),
  ('office_admin',  'Office assistant / Admin',   'அலுவலக உதவியாளர்',         'office assistant admin back office clerk',                      6),
  ('data_entry',    'Data entry operator',        'டேட்டா என்ட்ரி',            'data entry computer operator typist',                            7),
  ('accountant',    'Accountant',                 'கணக்காளர்',                'accounts accounting tally gst billing',                         8),
  ('sales',         'Sales executive',            'சேல்ஸ்',                   'sales marketing field sales salesman',                          9),
  ('telecaller',    'Telecaller / Customer care', 'டெலிகாலர்',                'telecaller call centre bpo customer care support',              10),
  ('receptionist',  'Receptionist',               'வரவேற்பாளர்',              'front office reception',                                       11),
  ('machine_op',    'Machine operator',           'மெஷின் ஆப்பரேட்டர்',        'machine operator production operator lathe',                   12),
  ('cnc',           'CNC / VMC operator',         'CNC ஆப்பரேட்டர்',          'cnc vmc programmer',                                           13),
  ('welder',        'Welder',                     'வெல்டர்',                  'welding arc mig tig fabrication fabricator',                   14),
  ('fitter',        'Fitter / Mechanic',          'பிட்டர் / மெக்கானிக்',      'fitter mechanic maintenance',                                  15),
  ('electrician_ind','Electrician (company)',     'எலக்ட்ரீஷியன் (நிறுவனம்)', 'electrician wireman electrical maintenance',                  16),
  ('technician',    'Technician',                 'டெக்னீஷியன்',              'technician service engineer iti diploma',                     17),
  ('storekeeper',   'Store keeper / Warehouse',   'ஸ்டோர் கீப்பர்',           'store keeper warehouse inventory godown',                     18),
  ('supervisor',    'Supervisor',                 'சூப்பர்வைசர்',             'supervisor team leader in charge',                            19),
  ('cook',          'Cook / Kitchen staff',       'சமையல்காரர்',              'cook chef kitchen catering',                                   20),
  ('tailor',        'Tailor',                     'தையல்காரர்',               'tailoring stitching sewing',                                   21),
  ('teacher',       'Teacher / Tutor',            'ஆசிரியர்',                 'teacher tutor tuition faculty',                                22),
  ('nurse',         'Nurse / Caretaker',          'செவிலியர் / பராமரிப்பாளர்', 'nurse caretaker care taker patient care home nurse',           23),
  ('it',            'Software / IT',              'சாப்ட்வேர் / IT',          'software developer programmer it support web',                 24);

create table member_job_roles (
  member_id bigint not null references members (id) on delete cascade,
  role_id int not null references job_roles (id),
  created_at timestamptz not null,
  primary key (member_id, role_id)
);
create index member_job_roles_role_idx on member_job_roles (role_id);

-- A company's search for a role (daily limit, and what it was sent).
create table job_searches (
  id bigserial primary key,
  employer_id bigint not null references members (id) on delete cascade,
  role_id int not null references job_roles (id),
  sent int not null default 0,
  created_at timestamptz not null
);
create index job_searches_employer_idx on job_searches (employer_id, created_at desc);

-- One private profile link per company and candidate (like the house links). "Ask to contact" asks the
-- candidate; their number goes to the company only on "Yes".
create table profile_links (
  token text primary key,
  seeker_id bigint not null references members (id) on delete cascade,
  employer_id bigint not null references members (id) on delete cascade,
  role_id int not null references job_roles (id),
  distance_m int,
  created_at timestamptz not null,
  expires_at timestamptz not null,
  opened_at timestamptz,
  asked_at timestamptz,                                      -- the company asked to contact them
  answer text check (answer in ('yes', 'no')),
  answered_at timestamptz
);
create index profile_links_pair_idx on profile_links (employer_id, seeker_id, created_at desc);
