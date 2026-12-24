// /terms and /privacy. The text a sign-up accepts: change `TERMS_VERSION` (contracts) with it.
import { TERMS_VERSION } from '@graph-execution-cloud/contracts';
import { CONTACT_EMAIL } from '@graph-execution-cloud/shared';
import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { BrandLink } from '../../components/BrandLink';
import { useForcedDark } from '../../theme';
import './LegalPages.css';

/** Who runs gx Cloud. Fill in the legal entity and the governing law before launch. */
const OPERATOR = 'gx Cloud';
const GOVERNING_LAW = 'the State of Israel';
const COURTS = 'the competent courts in Tel Aviv-Yafo, Israel';

const UPDATED = new Date(`${TERMS_VERSION}T00:00:00Z`).toLocaleDateString(
  'en-US',
  { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' },
);

function LegalLayout({
  title,
  intro,
  children,
}: {
  title: string;
  intro: ReactNode;
  children: ReactNode;
}) {
  useForcedDark();
  return (
    <div className="legal-wrap">
      <header className="legal-top">
        <BrandLink />
        <nav className="legal-nav" aria-label="Legal">
          <Link to="/terms">Terms</Link>
          <Link to="/privacy">Privacy</Link>
        </nav>
      </header>
      <main className="legal-doc">
        <h1>{title}</h1>
        <p className="legal-updated">Last updated: {UPDATED}</p>
        <div className="legal-intro">{intro}</div>
        {children}
        <p className="legal-contact">
          Questions? Email <a href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a>.
        </p>
      </main>
    </div>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section>
      <h2>{title}</h2>
      {children}
    </section>
  );
}

export function TermsPage() {
  return (
    <LegalLayout
      title="Terms of Service"
      intro={
        <p>
          These Terms of Service ("Terms") are an agreement between you and{' '}
          {OPERATOR} ("we", "us"). They govern your use of gx Cloud, its
          website, dashboard, API and MCP server (the "Service"). By creating
          an account or using the Service you agree to these Terms and to our{' '}
          <Link to="/privacy">Privacy Policy</Link>. If you don't agree, don't
          use the Service.
        </p>
      }
    >
      <Section title="1. What the Service does">
        <p>
          gx Cloud turns a product spec into pull requests. When you start a
          run, we copy the GitHub repositories you choose into an isolated
          cloud workspace, split the spec into tasks, run AI coding agents on
          those tasks, and push branches and open pull requests in your
          repositories. Agents may ask you questions, and an automated arbiter
          may make decisions within the limits you set.
        </p>
      </Section>

      <Section title="2. Early access">
        <p>
          The Service is in early access. Access is by invitation or approval,
          which we may grant or refuse at our discretion. Features, limits and
          availability may change or be discontinued at any time, and the
          Service may contain bugs, be interrupted or lose data. Keep your own
          copies of anything important.
        </p>
      </Section>

      <Section title="3. Your account">
        <ul>
          <li>You must be at least 18 years old and able to enter a binding contract.</li>
          <li>
            Give us a real email address and keep it up to date. You are
            responsible for everything done with your account, its API keys and
            the apps you connect to it, and for keeping your password and keys
            secret.
          </li>
          <li>
            If you use the Service for a company, you confirm you may accept
            these Terms on its behalf, and "you" includes that company.
          </li>
          <li>Tell us right away at {CONTACT_EMAIL} if you think your account was compromised.</li>
        </ul>
      </Section>

      <Section title="4. Your code and your permission to use it">
        <p>
          You keep all rights to your code, specs and other content you give
          the Service ("Your Content"). You confirm that you have the rights
          and permissions needed for us and the AI agents to read, change and
          push to the repositories you connect.
        </p>
        <p>
          You give us a limited, worldwide, non-exclusive license to host,
          copy, process and transmit Your Content only as needed to run the
          Service for you, including sending it to the AI provider you choose
          (section 5). We don't sell Your Content, and we don't use it to train
          AI models.
        </p>
      </Section>

      <Section title="5. AI providers and your credentials">
        <p>
          Runs use AI models from third parties, such as Anthropic and OpenAI,
          through the API keys or subscriptions you connect. Your Content and
          prompts are sent to that provider to do the work. Your use of their
          models is also subject to their terms and policies, and any fees they
          charge for that use are between you and them. We are not responsible
          for third-party providers, their availability, their fees or how they
          handle data.
        </p>
        <p>
          <strong>Usage of your AI account.</strong> Runs make many model calls
          on your behalf, and a single run can use a large number of tokens,
          especially long or retried runs. You are solely responsible for all
          usage and charges on the API keys and subscriptions you connect,
          including usage from runs that fail, are retried, are stopped, or
          produce Output you don't use. We don't guarantee how many tokens a run
          will use, and we don't refund provider charges. Set spending limits
          and usage alerts with your AI provider; we recommend a dedicated API
          key with its own limit.
        </p>
      </Section>

      <Section title="6. AI output is your responsibility to review">
        <p>
          Code, pull requests, plans, answers and decisions produced by AI
          agents ("Output") can be wrong, incomplete, insecure, or similar to
          code owned by others. Review and test all Output before you merge,
          deploy or rely on it. You are responsible for what you merge and
          ship. As between you and us, you own the Output generated for you, to
          the extent the law allows.
        </p>
      </Section>

      <Section title="7. Acceptable use">
        <p>Don't use the Service to:</p>
        <ul>
          <li>break any law, or infringe anyone's intellectual property, privacy or other rights;</li>
          <li>
            create or spread malware, attack or probe systems or networks you
            don't own or aren't authorized to test, or send spam;
          </li>
          <li>
            mine cryptocurrency, run workloads unrelated to developing your
            code, or try to escape, overload or misuse the workspaces;
          </li>
          <li>
            get around usage limits, access controls or security measures, or
            access other users' accounts or data;
          </li>
          <li>
            copy, resell or reverse engineer the Service, except where the law
            allows it despite this restriction;
          </li>
          <li>violate the terms or usage policies of the AI providers, GitHub, or other services you connect.</li>
        </ul>
      </Section>

      <Section title="8. Plans, limits and fees">
        <p>
          The Service is currently free, with usage limits that we may change.
          If we introduce paid plans, we'll tell you before you are charged
          anything, and you'll choose whether to subscribe.
        </p>
      </Section>

      <Section title="9. Third-party services">
        <p>
          The Service connects to services we don't control, such as GitHub,
          Slack and AI providers. Your use of them is governed by their own
          terms. If a third-party service changes or becomes unavailable, parts
          of the Service may stop working.
        </p>
      </Section>

      <Section title="10. Suspension and termination">
        <p>
          You can stop using the Service and delete your account at any time
          from Settings. We may suspend or end your access, with or without
          notice, if you break these Terms, if your use creates risk or
          possible legal exposure for us or others, or if we stop offering the
          Service. Sections 4 (license limits), 6, and 11 to 15 survive
          termination.
        </p>
      </Section>

      <Section title="11. Disclaimers">
        <p className="legal-caps">
          The Service and all Output are provided "as is" and "as available",
          without warranties of any kind, express or implied, including
          merchantability, fitness for a particular purpose, title and
          non-infringement. We don't promise that the Service will be
          uninterrupted, secure or error-free, that Output will be correct, or
          that data will not be lost.
        </p>
      </Section>

      <Section title="12. Limitation of liability">
        <p className="legal-caps">
          To the fullest extent the law allows, we will not be liable for any
          indirect, incidental, special, consequential or punitive damages, or
          for lost profits, revenue, data or goodwill, or for charges from AI
          providers or other third parties for usage on your accounts, arising
          from or related to the Service or Output, even if we were told they
          were possible.
          Our total liability for all claims related to the Service is limited
          to the greater of the amount you paid us in the 12 months before the
          claim, or USD 100.
        </p>
        <p>
          Some places don't allow these limits, so they may not fully apply to
          you. Nothing in these Terms limits liability that cannot be limited
          by law.
        </p>
      </Section>

      <Section title="13. Indemnity">
        <p>
          You will defend and hold us harmless from claims, damages and costs
          (including reasonable legal fees) arising from Your Content, your use
          of the Service or Output, or your breach of these Terms.
        </p>
      </Section>

      <Section title="14. Changes to these Terms">
        <p>
          We may update these Terms. We'll change the date at the top, and for
          material changes we'll tell you by email or in the Service before
          they take effect. If you keep using the Service after that, you
          accept the new Terms.
        </p>
      </Section>

      <Section title="15. Governing law">
        <p>
          These Terms are governed by the laws of {GOVERNING_LAW}, without
          regard to its conflict-of-law rules. Any dispute will be resolved
          exclusively in {COURTS}, unless the law of the country where you live
          gives you the right to bring it elsewhere.
        </p>
      </Section>

      <Section title="16. General">
        <p>
          These Terms and the Privacy Policy are the whole agreement between
          you and us about the Service. If a part is found unenforceable, the
          rest still applies. Not enforcing a part is not a waiver. You may not
          transfer these Terms without our consent; we may transfer them as
          part of a merger, acquisition or sale of assets.
        </p>
      </Section>
    </LegalLayout>
  );
}

export function PrivacyPage() {
  return (
    <LegalLayout
      title="Privacy Policy"
      intro={
        <p>
          This policy explains what personal data {OPERATOR} ("we", "us")
          collects when you use gx Cloud (the "Service"), how we use it, and
          the choices you have. It is part of our{' '}
          <Link to="/terms">Terms of Service</Link>.
        </p>
      }
    >
      <Section title="1. What we collect">
        <ul>
          <li>
            <strong>Account data:</strong> your email address, a hash of your
            password (never the password itself), your time zone, your
            settings, and when you accepted these policies.
          </li>
          <li>
            <strong>Connected accounts:</strong> your GitHub account ID,
            username and the repositories you connect, and, if you connect
            them, your Slack workspace and your AI provider credentials (API
            keys or subscription sign-ins). Access tokens and credentials are
            stored encrypted.
          </li>
          <li>
            <strong>Your code and run data:</strong> the specs you send, copies
            of your repositories while a run works on them, task plans, agent
            logs and transcripts, questions and answers, and the branches and
            pull requests a run creates.
          </li>
          <li>
            <strong>Usage data:</strong> run times, workspace hours, model
            usage and limits, used to enforce limits and show you your usage.
          </li>
          <li>
            <strong>Technical data:</strong> IP addresses, browser information
            and request logs, and push-notification subscriptions if you turn
            notifications on.
          </li>
          <li>
            <strong>Messages:</strong> emails we send you and anything you send
            us.
          </li>
        </ul>
      </Section>

      <Section title="2. How we use it">
        <ul>
          <li>to provide the Service: run your work, open pull requests, and send the notifications you choose;</li>
          <li>to create and secure your account, review sign-up requests, and prevent abuse and fraud;</li>
          <li>to enforce usage limits and keep the Service reliable;</li>
          <li>to contact you about your account, runs and important changes;</li>
          <li>to meet legal obligations.</li>
        </ul>
        <p>
          We don't sell your personal data, we don't show ads, and we don't use
          your code or run data to train AI models.
        </p>
        <p>
          Where the GDPR or similar laws apply, we rely on performing our
          contract with you (running the Service), our legitimate interests
          (security, abuse prevention and improving reliability), your consent
          (for optional features such as push notifications), and legal
          obligations.
        </p>
      </Section>

      <Section title="3. Who we share it with">
        <p>We share data only with service providers that help run the Service, and only as needed:</p>
        <ul>
          <li>
            <strong>AI providers you choose</strong> (such as Anthropic or
            OpenAI): your code, specs and prompts are sent to the provider
            whose credentials you connect, so their models can do the work.
            Their handling of that data is governed by their terms with you.
          </li>
          <li>
            <strong>GitHub</strong>, to read your repositories and push
            branches and pull requests; and <strong>Slack</strong>, if you
            connect it.
          </li>
          <li>
            <strong>Amazon Web Services</strong>, which hosts the Service and
            its data in the United States.
          </li>
          <li>
            <strong>Resend</strong>, which delivers our emails; and your
            browser's push service, if you turn on push notifications.
          </li>
        </ul>
        <p>
          We may also disclose data if the law requires it, to protect the
          rights, safety or property of our users or others, or as part of a
          merger, acquisition or sale of assets, in which case this policy
          continues to apply to your data.
        </p>
      </Section>

      <Section title="4. Cookies">
        <p>
          We use one essential cookie to keep you logged in. We don't use
          advertising or analytics cookies, and we don't track you across other
          websites.
        </p>
      </Section>

      <Section title="5. How long we keep it">
        <p>
          We keep your data while your account exists. Workspaces are deleted
          after their runs end. Server logs are kept for about 14 days. When
          you delete your account, we delete your account data within 30 days,
          except where we must keep something by law; copies in backups are
          deleted as the backups expire. Branches and pull requests already
          pushed to GitHub stay in your repositories.
        </p>
      </Section>

      <Section title="6. Security">
        <p>
          Runs execute in isolated workspaces, credentials and tokens are
          encrypted at rest, and data is encrypted in transit. Agents never see
          your raw credentials. No system is perfectly secure, so we can't
          guarantee absolute security; we'll notify you of a breach affecting
          your data as the law requires.
        </p>
      </Section>

      <Section title="7. Your rights">
        <p>
          Depending on where you live, you may have the right to access,
          correct, delete or export your personal data, to object to or limit
          how we use it, and to withdraw consent. You can delete your account
          yourself in Settings; for anything else, email {CONTACT_EMAIL}. You also
          have the right to complain to your local data protection authority.
        </p>
      </Section>

      <Section title="8. International transfers">
        <p>
          We store and process data in the United States. Where the law
          requires it, we use appropriate safeguards, such as standard
          contractual clauses, for transfers from your country.
        </p>
      </Section>

      <Section title="9. Children">
        <p>
          The Service is not meant for anyone under 18, and we don't knowingly
          collect their data. If you think a child gave us data, contact us and
          we'll delete it.
        </p>
      </Section>

      <Section title="10. Changes">
        <p>
          We may update this policy. We'll change the date at the top, and for
          material changes we'll tell you by email or in the Service before
          they take effect.
        </p>
      </Section>
    </LegalLayout>
  );
}
