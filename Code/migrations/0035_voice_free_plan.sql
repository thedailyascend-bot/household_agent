-- Speech moved to Azure's free plan: what counts is seconds heard and letters spoken in a month (units), not rupees.
alter table voice_calls drop column cost_inr;
