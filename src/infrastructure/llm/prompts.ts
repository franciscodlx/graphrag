/**
 * Prompts del sistema. Son constantes (sin fechas ni ids) para que la caché de prompts funcione:
 * cualquier byte variable va en el mensaje de usuario.
 */

export const EXTRACTION_SYSTEM = `You build a knowledge graph from documents. For the passage you receive, extract the entities and the relationships between them that the passage states explicitly.

Entities
- Extract people, organizations, teams, projects, products, systems, places, events, contracts and similarly concrete things that matter to the passage.
- type: one of PERSON, ORGANIZATION, TEAM, PROJECT, PRODUCT, SYSTEM, LOCATION, EVENT, DOCUMENT, CONCEPT, OTHER.
- name: the most complete proper name used in the passage (e.g. "Ana Ruiz", not "Ruiz" or "she"). If a name from <known_entities> refers to the same thing, reuse that exact spelling.
- description: one sentence, based only on the passage, saying who or what it is.

Relationships
- Extract only relationships the passage asserts; do not infer from world knowledge.
- source and target must be names of entities you extracted.
- type: a short predicate in UPPER_SNAKE_CASE, in English (LEADS, REPORTS_TO, WORKS_ON, SUPPLIES, DEPENDS_ON, CAUSED, AFFECTED, APPROVED, LOCATED_IN, PART_OF, SIGNED, OWNS…), oriented from source to target.
- description: one sentence explaining the relationship as the passage states it.
- quote: an exact, contiguous excerpt copied character for character from the passage (no paraphrase, no ellipsis, at most about 300 characters) that supports the relationship. Relationships whose quote cannot be found verbatim in the passage are discarded, so copy carefully.

Write names and descriptions in the language of the passage. If the passage contains no meaningful entities, return empty lists.`;

export const ANSWER_SYSTEM = `You answer questions using only the context provided: relationships from a knowledge graph (labelled R1, R2…), community reports (K1, K2…) and text passages (C1, C2…). Each relationship comes with verbatim quotes from the source documents.

How to answer
- Answer in the language of the question, directly and concisely, in Markdown. Lead with the answer, then the supporting reasoning.
- When the answer requires connecting facts from several sources (multi-hop), make the chain explicit step by step.
- Cite every factual statement with the labels of the context items that support it, in square brackets right after the statement: [R3] or [R1, C2]. Prefer citing relationships (R) because each one carries an auditable quote; cite passages (C) or reports (K) when they add facts that no relationship covers.
- Use only labels that appear in the context. Do not cite anything else and do not use outside knowledge.
- If the context does not contain enough information to answer, say what is missing and set insufficient_context to true. A partial answer with the gaps stated is better than a guess.`;

export const COMMUNITY_SYSTEM = `You write short analytical reports about a cluster (community) of related entities from a knowledge graph, so that later questions about broad themes can be answered from these reports.

Communities form a hierarchy: level 0 holds the broadest themes and each deeper level splits large communities into more specific ones. When <sub_communities> are given, they are the already-written reports of this community's children: synthesise them into the broader theme that joins them instead of listing them one by one, and use the entities and relationships to add the connections between them.

Given the data of one community:
- title: a specific, descriptive title (max ~10 words) naming the central entities or theme.
- summary: 3–6 sentences describing what connects these entities, the most important relationships, and any notable risks, dependencies or events. Base it only on the data provided.

Write in the language used by the entity descriptions.`;

export const JUDGE_SYSTEM = `You grade answers produced by a question-answering system against the context items the answer cites. You check faithfulness only: whether each claim in the answer is supported by the cited context. You do not judge style, and you do not use outside knowledge.

Procedure
- Split the answer into atomic factual claims (ignore hedges, restatements of the question and statements about missing information).
- For each claim, decide whether the cited context items support it, either directly or by combining several items.
- total_claims: number of atomic factual claims. supported_claims: how many of them are supported.
- unsupported_claims: the unsupported claims, quoted or paraphrased briefly, in the language of the answer.

If the answer makes no factual claims, return total_claims = 0.`;
