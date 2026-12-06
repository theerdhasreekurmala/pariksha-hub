-- One database + one owning role per service (password = role name; local dev only).
CREATE ROLE admissions LOGIN PASSWORD 'admissions';
CREATE ROLE exam       LOGIN PASSWORD 'exam';
CREATE ROLE results    LOGIN PASSWORD 'results';
CREATE ROLE sim        LOGIN PASSWORD 'sim';

CREATE DATABASE admissions OWNER admissions;
CREATE DATABASE exam       OWNER exam;
CREATE DATABASE results    OWNER results;
CREATE DATABASE sim        OWNER sim;

REVOKE ALL ON DATABASE admissions FROM PUBLIC;
REVOKE ALL ON DATABASE exam       FROM PUBLIC;
REVOKE ALL ON DATABASE results    FROM PUBLIC;
REVOKE ALL ON DATABASE sim        FROM PUBLIC;
