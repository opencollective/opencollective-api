import '../../server/env';

import { omit } from 'lodash';
import { QueryTypes } from 'sequelize';

import OrderStatuses from '../../server/constants/order-status';
import models, { sequelize } from '../../server/models';
import { paypalRequestV2 } from '../../server/paymentProviders/paypal/api';
import { recordPaypalCapture } from '../../server/paymentProviders/paypal/payment';
import { PaypalCapture, PaypalOrder } from '../../server/types/paypal';

const migrate = async () => {
  const orders = await sequelize.query(
    `
    SELECT
      o.*,
      pm.data -> 'orderId' AS "__paypalOrderId__"
    FROM
      "Orders" o
    INNER JOIN
      "PaymentMethods" pm ON o."PaymentMethodId" = pm.id
    INNER JOIN
      "Collectives" c ON o."CollectiveId" = c.id
    LEFT JOIN "Transactions" t
      ON t."OrderId" = o.id
    WHERE
      o."data" -> 'error' ->> 'message' = 'createFromContributionPayload: currency should be set'
      AND t.id IS NULL
  `,
    {
      type: QueryTypes.SELECT,
      model: models.Order,
      mapToModel: true,
    },
  );

  for (const order of orders) {
    // Preload data
    order.collective = await order.getCollective();
    order.paymentMethod = await order.getPaymentMethod();
    const hostCollective = await order.collective.getHostCollective();

    // Fetch payment info
    const paypalOrderId = (order.dataValues as typeof order.dataValues & { __paypalOrderId__: string | null })[
      '__paypalOrderId__'
    ];
    const paypalOrderUrl = `checkout/orders/${paypalOrderId}`;
    const paypalOrderDetails = await paypalRequestV2(paypalOrderUrl, hostCollective, 'GET');
    const captureId = (paypalOrderDetails.purchase_units as PaypalOrder['purchase_units'])[0].payments.captures[0].id;
    const captureUrl = `payments/captures/${captureId}`;
    const captureDetails = (await paypalRequestV2(captureUrl, hostCollective, 'GET')) as PaypalCapture;

    // Record payment info
    if (process.env.DRY) {
      console.log(`Would migrate order #${order.id} with ${JSON.stringify(captureDetails)}`);
    } else {
      await recordPaypalCapture(order, captureDetails);
      const newOrderData = omit(order.data, 'error');
      await order.update({ processedAt: new Date(), status: OrderStatuses.PAID, data: newOrderData });
    }
  }
};

const main = async () => {
  return migrate();
};

if (require.main === module) {
  main()
    .then(() => process.exit())
    .catch(e => {
      console.error(e);
      process.exit(1);
    });
}
