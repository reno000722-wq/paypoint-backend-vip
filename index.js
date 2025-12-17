const midtransClient = require('midtrans-client');
const crypto = require('crypto');

// Midtrans Configuration
const snap = new midtransClient.Snap({
    isProduction: true,
    serverKey: 'Mid-server-MvCBIby0haOKAQcN8SQWMuzp',
    clientKey: 'Mid-client-39wLDpap6KFs9ntj'
});

// VIP Reseller Configuration
const VIPRESELLER = {
    apiId: 'WB3KjHiF',
    apiKey: 'YoS0rWZwrn9OAhu2FjCFaZ5lGuY2eTjrd2o03YYm5mFRP1u94wHAPz7Bgg5Kd7FW',
    sign: 'c3b8142f58645e23cea34f77a3fd7628',
    url: 'https://vip-reseller.co.id/api'
};

// In-memory storage (temporary - until database added)
const transactions = new Map();
const pendingPayments = new Map();

// Helper: Generate VIP Reseller signature
function generateVIPSignature() {
    const data = VIPRESELLER.apiId + VIPRESELLER.apiKey + VIPRESELLER.sign;
    return crypto.createHash('md5').update(data).digest('hex');
}

// Helper: Call VIP Reseller API
async function callVIPReseller(endpoint, method = 'GET', data = {}) {
    const signature = generateVIPSignature();
    
    const url = `${VIPRESELLER.url}/${endpoint}`;
    const options = {
        method: method,
        headers: { 
            'Content-Type': 'application/json',
            'api-id': VIPRESELLER.apiId,
            'api-key': VIPRESELLER.apiKey
        }
    };

    if (method === 'POST') {
        options.body = JSON.stringify({
            ...data,
            sign: signature
        });
    }

    const response = await fetch(url, options);
    return await response.json();
}

// Get price list from VIP Reseller
async function getPriceList(type = 'pulsa') {
    try {
        // VIP Reseller endpoint for price list
        const result = await callVIPReseller('prepaid', 'GET');
        
        console.log('VIP Reseller response:', JSON.stringify(result).substring(0, 500));
        
        if (result.data && Array.isArray(result.data)) {
            let filtered = result.data;
            
            // Filter by category
            if (type === 'pulsa') {
                filtered = filtered.filter(item => 
                    item.category && 
                    (item.category.toLowerCase().includes('pulsa') || 
                     item.type === 'pulsa')
                );
            } else if (type === 'data') {
                filtered = filtered.filter(item => 
                    item.category && 
                    item.category.toLowerCase().includes('data')
                );
            } else if (type === 'pln') {
                filtered = filtered.filter(item => 
                    item.category && 
                    (item.category.toLowerCase().includes('pln') || 
                     item.category.toLowerCase().includes('token listrik'))
                );
            }
            
            console.log(`Filtered ${type} products:`, filtered.length);
            
            // Format to match frontend expectations
            return filtered.slice(0, 100).map(item => ({
                sku: item.code || item.product_code,
                name: item.name || item.product_name,
                brand: item.brand || item.operator || 'Unknown',
                category: item.category || type,
                price: item.price || item.sell_price || 0,
                admin: 1500,
                total: (item.price || item.sell_price || 0) + 1500,
                status: item.status === 'available' || item.seller_status ? 'available' : 'unavailable'
            }));
        }
        
        console.log('No data in VIP Reseller response');
        return [];
    } catch (error) {
        console.error('Get price list error:', error);
        return [];
    }
}

// Purchase product from VIP Reseller
async function purchaseProduct(sku, customerId, refId) {
    try {
        const result = await callVIPReseller('order', 'POST', {
            ref_id: refId,
            product_code: sku,
            target: customerId
        });
        
        return result;
    } catch (error) {
        console.error('Purchase error:', error);
        throw error;
    }
}

// Check balance
async function checkBalance() {
    try {
        const result = await callVIPReseller('profile', 'GET');
        return result;
    } catch (error) {
        console.error('Check balance error:', error);
        return { data: { balance: 0 } };
    }
}

module.exports = async (req, res) => {
    // Enable CORS
    res.setHeader('Access-Control-Allow-Credentials', true);
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET,OPTIONS,PATCH,DELETE,POST,PUT');
    res.setHeader('Access-Control-Allow-Headers', 'X-CSRF-Token, X-Requested-With, Accept, Accept-Version, Content-Length, Content-MD5, Content-Type, Date, X-Api-Version');

    if (req.method === 'OPTIONS') {
        res.status(200).end();
        return;
    }

    const { pathname } = new URL(req.url, `http://${req.headers.host}`);

    // Health check
    if (pathname === '/' || pathname === '/api' || pathname === '/api/') {
        const balance = await checkBalance();
        return res.status(200).json({ 
            status: 'OK', 
            message: 'PayPoint API with VIP Reseller is running',
            timestamp: new Date().toISOString(),
            integrations: {
                midtrans: true,
                vipreseller: true,
                balance: balance.data?.balance || 0
            }
        });
    }

    // Get products
    if (pathname === '/api/products' && req.method === 'GET') {
        try {
            const url = new URL(req.url, `http://${req.headers.host}`);
            const type = url.searchParams.get('type') || 'pulsa';
            
            const products = await getPriceList(type);
            
            return res.status(200).json({
                success: true,
                type: type,
                count: products.length,
                products: products
            });
        } catch (error) {
            return res.status(500).json({
                success: false,
                message: 'Failed to get products',
                error: error.message
            });
        }
    }

    // Create transaction with real product
    if (pathname === '/api/create-transaction' && req.method === 'POST') {
        try {
            const {
                sku,
                customer_no,
                product_name,
                price,
                customer_email,
                customer_name
            } = req.body;

            if (!sku || !customer_no || !price || !customer_email || !customer_name) {
                return res.status(400).json({
                    success: false,
                    message: 'Missing required fields'
                });
            }

            const adminFee = 1500;
            const totalAmount = parseInt(price) + adminFee;
            const orderId = `PPOB-${Date.now()}`;

            // Save pending payment
            pendingPayments.set(orderId, {
                orderId,
                sku,
                customer_no,
                product_name,
                price: parseInt(price),
                admin_fee: adminFee,
                total: totalAmount,
                customer_email,
                customer_name,
                status: 'pending',
                created_at: new Date().toISOString()
            });

            // Create Midtrans transaction
            const parameter = {
                transaction_details: {
                    order_id: orderId,
                    gross_amount: totalAmount
                },
                customer_details: {
                    first_name: customer_name,
                    email: customer_email,
                    phone: customer_no
                },
                item_details: [
                    {
                        id: sku,
                        price: parseInt(price),
                        quantity: 1,
                        name: product_name
                    },
                    {
                        id: 'admin-fee',
                        price: adminFee,
                        quantity: 1,
                        name: 'Biaya Admin'
                    }
                ]
            };

            const transaction = await snap.createTransaction(parameter);

            return res.status(200).json({
                success: true,
                order_id: orderId,
                snap_token: transaction.token,
                redirect_url: transaction.redirect_url
            });

        } catch (error) {
            console.error('Transaction error:', error);
            return res.status(500).json({
                success: false,
                message: 'Failed to create transaction',
                error: error.message
            });
        }
    }

    // Midtrans notification webhook
    if (pathname === '/api/midtrans-notification' && req.method === 'POST') {
        try {
            const coreApi = new midtransClient.CoreApi({
                isProduction: true,
                serverKey: 'Mid-server-MvCBIby0haOKAQcN8SQWMuzp',
                clientKey: 'Mid-client-39wLDpap6KFs9ntj'
            });

            const notification = req.body;
            const statusResponse = await coreApi.transaction.notification(notification);

            const orderId = statusResponse.order_id;
            const transactionStatus = statusResponse.transaction_status;
            const fraudStatus = statusResponse.fraud_status;

            console.log(`Notification: ${orderId} - ${transactionStatus} - ${fraudStatus}`);

            // If payment success, purchase from VIP Reseller
            if ((transactionStatus === 'capture' && fraudStatus === 'accept') || 
                transactionStatus === 'settlement') {
                
                const pendingPayment = pendingPayments.get(orderId);
                
                if (pendingPayment && pendingPayment.status === 'pending') {
                    console.log(`Processing purchase for ${orderId}...`);
                    
                    try {
                        // Purchase from VIP Reseller
                        const purchaseResult = await purchaseProduct(
                            pendingPayment.sku,
                            pendingPayment.customer_no,
                            orderId
                        );
                        
                        console.log('VIP Reseller result:', purchaseResult);
                        
                        // Save completed transaction
                        const completedTrx = {
                            ...pendingPayment,
                            status: 'success',
                            vipreseller_response: purchaseResult,
                            completed_at: new Date().toISOString()
                        };
                        
                        transactions.set(orderId, completedTrx);
                        pendingPayments.delete(orderId);
                        
                        console.log(`✅ Transaction ${orderId} completed successfully!`);
                        
                    } catch (error) {
                        console.error(`❌ VIP Reseller purchase failed for ${orderId}:`, error);
                        
                        // Save failed transaction
                        transactions.set(orderId, {
                            ...pendingPayment,
                            status: 'failed',
                            error: error.message,
                            failed_at: new Date().toISOString()
                        });
                    }
                }
            }

            return res.status(200).json({
                success: true,
                message: 'Notification processed'
            });

        } catch (error) {
            console.error('Notification error:', error);
            return res.status(500).json({
                success: false,
                message: 'Failed to process notification',
                error: error.message
            });
        }
    }

    // Get transaction history
    if (pathname === '/api/transactions' && req.method === 'GET') {
        const allTransactions = Array.from(transactions.values());
        return res.status(200).json({
            success: true,
            count: allTransactions.length,
            transactions: allTransactions
        });
    }

    // Get single transaction
    if (pathname.startsWith('/api/transaction/') && req.method === 'GET') {
        const orderId = pathname.split('/').pop();
        const transaction = transactions.get(orderId) || pendingPayments.get(orderId);
        
        if (transaction) {
            return res.status(200).json({
                success: true,
                transaction
            });
        }
        
        return res.status(404).json({
            success: false,
            message: 'Transaction not found'
        });
    }

    // 404
    return res.status(404).json({
        success: false,
        message: 'Endpoint not found'
    });
};
